import { canonicalSessionOf } from "./RuntimeConversation.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { CustomHarnessRequestV2, CustomHarnessToolResultV2 } from "../Protocol/CustomHarness.ts"
import type { CustomHarnessToolResult } from "../Protocol/CustomHarness.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import { NativeToolCall } from "../Protocol/Native.ts"
import * as Equal from "effect/Equal"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import {
	legacyDiscoveryForStepCall,
	nonLegacyToolResultIds,
	projectLegacyStep,
} from "../LegacyDiscovery/index.ts"
import type { HarnessParkedCall, HarnessTurnOutcome, HarnessTurnRequest } from "./TurnContract.ts"
import { HarnessParkedCall as ParkedCall, HarnessSettledTurn } from "./TurnContract.ts"
import type { WorkspaceToolResult } from "../Workspace/Tools.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import type { HarnessTurnDriver } from "./HarnessTurn.ts"
import type { makeHarnessToolActions } from "./ToolActions.ts"
import { toolLimitFailure } from "./ToolLimit.ts"
import { hasImages } from "./ImageInput.ts"
import {
	boundedStepHistory,
	rememberToolHistory,
	stepAttemptKey,
	textOnlyStepHistory,
} from "./CustomStepHistory.ts"
import { logInfo } from "../Log.ts"

const RECOVERY_ALARM_DELAY_MS = 5000
// Leave room in the SQLite value for the cursor envelope and a bounded completion receipt.
const MAX_CURSOR_BYTES = 1_500_000

export interface ToolCall {
	readonly type: "tool_call"
	readonly id: string
	readonly name: string
	readonly arguments: Schema.JsonObject
}

const ToolCallWithThinking = Schema.Struct({
	...NativeToolCall.fields,
	thinking: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_THINKING_TEXT_LENGTH))),
})

export type StepToolResult = CustomHarnessToolResult
export type StepRequest = Omit<CustomHarnessRequestV2, "version" | "images" | "tool_results"> & {
	readonly tool_results: CustomHarnessRequestV2["tool_results"]
}

export type StepOutcome = typeof ToolCallWithThinking.Type | HarnessTurnOutcome
export const CustomStepProtocol = Schema.Struct({
	version: Schema.Literal(2),
	endpointDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
	images: Schema.optionalKey(Schema.Literal(true)),
	historyScopeDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
})
export type CustomStepProtocol = typeof CustomStepProtocol.Type
export const NativeStepReceipt = Schema.Union([ToolCallWithThinking, HarnessSettledTurn])
export type NativeStepReceipt = typeof NativeStepReceipt.Type
const sameReceipt = Schema.toEquivalence(NativeStepReceipt)
export const NativeStepCheckpoint = Schema.Struct({
	id: Schema.String.check(Schema.isUUID()),
	result: Schema.optionalKey(NativeStepReceipt),
})
type NativeStepCheckpoint = typeof NativeStepCheckpoint.Type

type InlineStepToolOutcome =
	| {
			readonly kind: "result"
			readonly wire: StepToolResult
			readonly result: WorkspaceToolResult
			readonly truncated?: true
	  }
	| { readonly kind: "paused" }
	| { readonly kind: "tool_limit" }

export type InlineStepToolExecutor = (
	call: ToolCall,
	signal: AbortSignal,
) => Promise<InlineStepToolOutcome>

interface StepTransport {
	readonly kind: "native" | "custom"
	readonly maximumCalls: number
	readonly prepareProtocol?: (signal: AbortSignal) => Promise<CustomStepProtocol | null>
	readonly refreshProtocol?: (
		protocol: CustomStepProtocol,
		signal: AbortSignal,
	) => Promise<CustomStepProtocol | null>
	readonly fits: (request: StepRequest, protocol?: CustomStepProtocol) => boolean
	readonly projectToolResults?: (
		request: StepRequest,
		turn: HarnessTurnRequest,
		protocol: CustomStepProtocol,
	) => StepRequest
	readonly exchange: (
		request: StepRequest,
		turn: HarnessTurnRequest,
		signal: AbortSignal,
		segment: number,
		receipt?: (outcome: NativeStepReceipt) => Promise<void>,
		protocol?: CustomStepProtocol,
		inlineTool?: InlineStepToolExecutor,
		onInlineContinuationDispatch?: (toolResultId: string) => void,
		stepId?: string,
	) => Promise<StepOutcome>
	readonly reattach?: (
		stepId: string,
		request: StepRequest,
		turn: HarnessTurnRequest,
		signal: AbortSignal,
		segment: number,
		receipt?: (outcome: NativeStepReceipt) => Promise<void>,
		inlineTool?: InlineStepToolExecutor,
		onInlineContinuationDispatch?: (toolResultId: string) => void,
	) => Promise<StepOutcome | "missing">
	readonly toolResult: (
		call: ToolCall,
		result: WorkspaceToolResult,
		truncated?: true,
		protocol?: CustomStepProtocol,
	) => StepToolResult
}

type RawObject = WorkerObjectState
type StepStorage = Pick<RawObject["storage"], "setAlarm" | "sync"> & {
	readonly kv: Pick<RawObject["storage"]["kv"], "get" | "put">
}

interface StepProgress {
	readonly prompt: Omit<StepRequest, "step" | "tool_results">
	readonly protocol?: CustomStepProtocol
	readonly results: ReadonlyArray<{
		readonly wire: StepToolResult
		readonly taskId?: number
	}>
}

type Settled = { readonly status: "settled"; readonly outcome: HarnessTurnOutcome }
type ActiveCursor = (
	| { readonly status: "ready"; readonly progress: StepProgress }
	| {
			readonly status: "sending"
			readonly progress: StepProgress
			readonly nativeReceipt?: NativeStepCheckpoint
	  }
	| { readonly status: "tool"; readonly progress: StepProgress; readonly call: ToolCall }
	| {
			readonly status: "paused"
			readonly progress: StepProgress
			readonly call: ToolCall
			readonly action: HarnessParkedCall
	  }
) & { readonly thinking?: string }
type Cursor = ActiveCursor | { readonly status: "started" } | Settled
const customV2Progress = Schema.Struct({
	prompt: CustomHarnessRequestV2.mapFields(
		Struct.omit(["version", "step", "images", "tool_results"]),
	),
	protocol: CustomStepProtocol,
	results: Schema.Array(
		Schema.Struct({
			wire: CustomHarnessToolResultV2.mapFields(Struct.omit(["content"])),
		}),
	),
})
export const CustomStepV2Cursor = Schema.Struct({
	status: Schema.Literal("started"),
	v2: Schema.Union([
		Schema.Struct({ status: Schema.Literal("ready"), progress: customV2Progress }),
		Schema.Struct({ status: Schema.Literal("sending"), progress: customV2Progress }),
		Schema.Struct({
			status: Schema.Literal("tool"),
			progress: customV2Progress,
			call: NativeToolCall,
		}),
		Schema.Struct({
			status: Schema.Literal("paused"),
			progress: customV2Progress,
			call: NativeToolCall,
			action: ParkedCall,
		}),
	]),
})
type StoredCursor = Cursor | typeof CustomStepV2Cursor.Type
const isCustomStepV2Cursor = Schema.is(CustomStepV2Cursor)

export interface SteppedHarnessContext {
	readonly ctx: {
		readonly id: Pick<RawObject["id"], "name">
		readonly storage: StepStorage
	}
	readonly first: HarnessTurnRequest
	readonly tools: HarnessToolHost
	readonly history: (request: HarnessTurnRequest) => ReadonlyArray<{
		readonly turn?: number
		readonly user: string
		readonly assistant: string
	}>
	readonly toolLimitReached?: (operation: string) => boolean
	readonly restoreWorkspace: ReturnType<typeof makeHarnessToolActions>["restoreWorkspace"]
}

const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)
const encoder = new TextEncoder()

const combineThinking = (previous: string | undefined, next: string | null | undefined) =>
	previous === undefined || next === null || next === undefined
		? (previous ?? next ?? undefined)
		: previous + truncateText("\n\n" + next, MAX_THINKING_TEXT_LENGTH - previous.length)

const carriedThinking = (thinking: string | undefined) =>
	thinking === undefined ? {} : { thinking }

interface InlineStatus {
	state: "idle" | "paused" | "tool_limit"
	call: ToolCall | undefined
}

const requestOf = ({ prompt, results }: StepProgress): StepRequest => ({
	...prompt,
	step: results.length + 1,
	tool_results: results.map(({ wire }) => wire),
})

export const readCustomStepProtocol = (
	kv: Pick<StepStorage["kv"], "get">,
	operationId: string,
): CustomStepProtocol | undefined => {
	const saved = kv.get(stepAttemptKey(operationId))
	return isCustomStepV2Cursor(saved) ? saved.v2.progress.protocol : undefined
}

export const openSteppedHarness = (
	options: SteppedHarnessContext,
	transport: StepTransport,
): HarnessTurnDriver => {
	const { ctx, first, tools } = options
	const error = (kind: string, message: string) =>
		failedHarnessTurn(`${transport.kind}_harness_${kind}`, message)
	const sessionId = canonicalSessionOf(ctx.id.name)
	if (sessionId === undefined) {
		throw new Error("A session id is required.")
	}
	const { storage } = ctx
	const alarm = () => storage.setAlarm(Date.now() + RECOVERY_ALARM_DELAY_MS)
	const fits = (progress: StepProgress) =>
		encoder.encode(JSON.stringify(progress)).byteLength <= MAX_CURSOR_BYTES &&
		transport.fits(requestOf(progress), progress.protocol)
	const projectStep = async (
		progress: StepProgress,
		turn: HarnessTurnRequest,
		signal: AbortSignal,
	) => {
		const step = await projectLegacyStep(
			requestOf(progress),
			progress.protocol,
			turn,
			tools.projectLegacyDiscovery,
			transport.toolResult,
			signal,
		)

		return progress.protocol === undefined
			? step
			: (transport.projectToolResults?.(step, turn, progress.protocol) ?? step)
	}
	return {
		submit: async () => {},
		settle: async (request, signal, segment = 1) => {
			const key = stepAttemptKey(request.operationId)
			const toolLimitReached = () => options.toolLimitReached?.(request.operationId) === true
			const read = () => storage.kv.get<StoredCursor>(key)
			const write = <State extends Cursor>(state: State) => {
				// Legacy hosts already interrupt "started" cursors without redispatching.
				const stored =
					"progress" in state && state.progress.protocol !== undefined
						? { status: "started" as const, v2: state }
						: state
				storage.kv.put(key, stored)
				return state
			}
			const finish = (
				outcome: HarnessTurnOutcome,
				scope?: string,
				step?: StepRequest,
			): HarnessTurnOutcome => {
				const current = read()
				if (current?.status === "settled") {
					return current.outcome
				}
				if (
					outcome.ok === true &&
					outcome.reply.stop_reason.type !== "refusal" &&
					scope !== undefined &&
					step !== undefined
				) {
					const portable = new Set(nonLegacyToolResultIds(step.tools, step.tool_results))
					rememberToolHistory(storage.kv, request.turn, scope, {
						...step,
						tool_results: step.tool_results.filter(({ id }) => portable.has(id)),
					})
				}
				return write({ status: "settled", outcome }).outcome
			}
			const assertActive = () => {
				signal.throwIfAborted()
				if (read()?.status === "settled") {
					throw new Error("The harness turn has settled.")
				}
			}
			const ready = (progress: StepProgress, thinking?: string): Cursor => {
				if (!fits(progress)) {
					const history = textOnlyStepHistory(progress.prompt.history)
					if (history !== progress.prompt.history) {
						const reduced = { ...progress, prompt: { ...progress.prompt, history } }
						if (fits(reduced)) {
							return write({ status: "ready", progress: reduced, ...carriedThinking(thinking) })
						}
					}
					return {
						status: "settled",
						outcome: finish(
							error(
								"request_limit",
								"The harness request is too large. If this agent has many tools, turn code mode on.",
							),
						),
					}
				}
				return write({ status: "ready", progress, ...carriedThinking(thinking) })
			}
			const saved = read()
			let cursor: Cursor | undefined =
				saved?.status === "started" && isCustomStepV2Cursor(saved) ? saved.v2 : saved
			try {
				assertActive()
				if (toolLimitReached()) {
					return finish(toolLimitFailure())
				}
				if (
					cursor !== undefined &&
					"progress" in cursor &&
					cursor.progress.protocol !== undefined
				) {
					const previous = cursor.progress.protocol
					const protocol = await transport.refreshProtocol?.(previous, signal)
					assertActive()
					if (protocol === undefined || protocol === null) {
						return finish(
							error("unavailable", "The custom harness endpoint changed during this turn."),
						)
					}
					if (protocol !== previous) {
						const prompt = {
							...cursor.progress.prompt,
							history: textOnlyStepHistory(cursor.progress.prompt.history),
						}
						cursor = write({ ...cursor, progress: { ...cursor.progress, prompt, protocol } })
					}
				}
				// Older custom cursors stored workspace results before the shared journal existed.
				if (cursor !== undefined && "progress" in cursor) {
					for (const { wire, taskId } of cursor.progress.results) {
						if (taskId !== undefined) {
							options.restoreWorkspace(
								request,
								taskId,
								{ id: wire.id, name: wire.name, arguments: wire.arguments },
								{ content: [{ type: "text", text: wire.text }], isError: wire.is_error },
								wire.truncated,
							)
						}
					}
				}
				if (cursor === undefined) {
					await alarm()
					assertActive()
					const protocol =
						transport.prepareProtocol === undefined
							? undefined
							: await transport.prepareProtocol(signal)
					assertActive()
					if (protocol === null) {
						return finish(
							error(
								"protocol_unavailable",
								"The custom harness did not advertise protocol version 2.",
							),
						)
					}
					if (protocol !== undefined && protocol.images !== true && hasImages(request.images)) {
						return finish(
							error(
								"images_unsupported",
								"The custom harness did not advertise image support for this model.",
							),
						)
					}
					const declarations = await tools.list(request, signal)
					assertActive()
					cursor = ready({
						prompt: {
							session_id: sessionId,
							operation_id: request.operationId,
							model: first.modelId,
							...(request.effort === undefined ? {} : { effort: request.effort }),
							system: request.system,
							...(request.systemContext === undefined
								? {}
								: { system_context: request.systemContext }),
							input: request.text,
							history: boundedStepHistory(
								options.history(request),
								storage.kv,
								request,
								protocol?.historyScopeDigest,
							),
							tools: declarations.map(({ name, description, parameters }) => ({
								name,
								description,
								parameters: decodeJsonObject(parameters),
							})),
						},
						results: [],
						...(protocol === undefined ? {} : { protocol }),
					})
				}
				for (;;) {
					switch (cursor.status) {
						case "settled":
							return cursor.outcome
						case "started":
							return finish(interruptedTurn)
						case "sending":
						case "ready": {
							let liveProgress: StepProgress = cursor.progress
							const previousThinking: string | undefined = cursor.thinking
							let response: StepOutcome
							let outbound: StepRequest | undefined
							const createStepExecution = (stepId: string | undefined) => {
								const record =
									stepId === undefined
										? undefined
										: async (receipt: NativeStepReceipt) => {
												assertActive()
												const current = read()
												if (current?.status !== "sending" || current.nativeReceipt?.id !== stepId) {
													throw new Error("The native step lost its saved request.")
												}
												if (
													current.nativeReceipt.result !== undefined &&
													!sameReceipt(current.nativeReceipt.result, receipt)
												) {
													throw new Error("The native step returned a different receipt.")
												}
												if (current.nativeReceipt.result === undefined) {
													write({ ...current, nativeReceipt: { id: stepId, result: receipt } })
												}
												await storage.sync()
											}
								const initialResultCount = liveProgress.results.length
								const dispatchedToolResults = new Set<string>()
								let inlineChain: Promise<unknown> = Promise.resolve()
								const inlineStatus: InlineStatus = { state: "idle", call: undefined }
								const inlineTool: InlineStepToolExecutor | undefined =
									stepId === undefined
										? undefined
										: (call, callSignal) => {
												const runInline = async (): Promise<InlineStepToolOutcome> => {
													assertActive()
													callSignal.throwIfAborted()
													const existing = liveProgress.results.find(
														({ wire }) => wire.id === call.id,
													)
													if (existing !== undefined) {
														if (
															existing.wire.name === call.name &&
															Equal.equals(existing.wire.arguments, call.arguments)
														) {
															return {
																kind: "result",
																wire: existing.wire,
																result: {
																	content: [{ type: "text", text: existing.wire.text }],
																	isError: existing.wire.is_error,
																},
																...(existing.wire.truncated === undefined
																	? {}
																	: { truncated: existing.wire.truncated }),
															}
														}
														throw new Error(
															"The harness requested an unavailable or repeated tool call.",
														)
													}
													if (
														toolLimitReached() ||
														liveProgress.results.length >= transport.maximumCalls
													) {
														inlineStatus.state = "tool_limit"
														return { kind: "tool_limit" }
													}
													if (!liveProgress.prompt.tools.some(({ name }) => name === call.name)) {
														throw new Error(
															"The harness requested an unavailable or repeated tool call.",
														)
													}
													await alarm()
													assertActive()
													inlineStatus.state = "idle"
													write({
														status: "tool",
														progress: liveProgress,
														...carriedThinking(previousThinking),
														call,
													})
													await storage.sync()
													assertActive()
													const legacyDiscovery = legacyDiscoveryForStepCall(
														liveProgress.prompt.tools,
														call.name,
													)
													// Pass the turn abort signal (not the container HTTP request signal)
													// so a transient container disconnect does not abort an in-flight
													// durable MCP call owned by the Durable Object.
													const resolution = await tools.call(
														request,
														{
															id: call.id,
															name: call.name,
															arguments: call.arguments,
															...(legacyDiscovery === undefined ? {} : { legacyDiscovery }),
														},
														signal,
													)
													assertActive()
													if (toolLimitReached()) {
														inlineStatus.state = "tool_limit"
														write({
															status: "sending",
															progress: liveProgress,
															...carriedThinking(previousThinking),
															nativeReceipt: { id: stepId },
														})
														await storage.sync()
														return { kind: "tool_limit" }
													}
													if (resolution.kind === "paused") {
														inlineStatus.call = call
														inlineStatus.state = "paused"
														write({
															status: "sending",
															progress: liveProgress,
															...carriedThinking(previousThinking),
															nativeReceipt: { id: stepId },
														})
														await storage.sync()
														return { kind: "paused" }
													}
													const wire = transport.toolResult(
														call,
														resolution.result,
														resolution.truncated,
														liveProgress.protocol,
													)
													liveProgress = {
														...liveProgress,
														results: [...liveProgress.results, { wire }],
													}
													write({
														status: "sending",
														progress: liveProgress,
														...carriedThinking(previousThinking),
														nativeReceipt: { id: stepId },
													})
													await storage.sync()
													return {
														kind: "result",
														wire,
														result: resolution.result,
														...(resolution.truncated === undefined
															? {}
															: { truncated: resolution.truncated }),
													}
												}
												const next = inlineChain.then(runInline, runInline)
												inlineChain = next.then(
													() => undefined,
													() => undefined,
												)
												return next
											}
								return {
									record,
									inlineTool,
									onDispatch: (id: string) => {
										dispatchedToolResults.add(id)
									},
									drain: async () => {
										await inlineChain
										assertActive()
									},
									resolveUnavailable: (
										candidate: StepOutcome,
									): HarnessTurnOutcome | Cursor | undefined => {
										if (
											"ok" in candidate &&
											!candidate.ok &&
											candidate.error._tag === "TurnFailed" &&
											candidate.error.error_type === "native_harness_unavailable"
										) {
											if (inlineStatus.state === "tool_limit" || toolLimitReached()) {
												return finish(toolLimitFailure())
											}
											if (inlineStatus.state === "paused" && inlineStatus.call !== undefined) {
												return write({
													status: "tool",
													progress: liveProgress,
													...carriedThinking(previousThinking),
													call: inlineStatus.call,
												})
											}
											if (liveProgress.results.length > initialResultCount) {
												const latestResult = liveProgress.results.at(-1)
												if (
													latestResult !== undefined &&
													dispatchedToolResults.has(latestResult.wire.id)
												) {
													return finish(interruptedTurn)
												}
												return ready(liveProgress, previousThinking)
											}
										}
										return undefined
									},
									inlineStatus,
								}
							}
							if (cursor.status === "sending") {
								if (cursor.nativeReceipt?.result !== undefined) {
									response = cursor.nativeReceipt.result
									logInfo("Recovered a recorded native step completion.")
								} else if (
									transport.reattach !== undefined &&
									cursor.nativeReceipt?.id !== undefined
								) {
									const stepId = cursor.nativeReceipt.id
									await alarm()
									assertActive()
									const step = await projectStep(liveProgress, request, signal)
									outbound = step
									assertActive()
									const execution = createStepExecution(stepId)
									const reattached = await transport.reattach(
										stepId,
										step,
										request,
										signal,
										segment,
										execution.record,
										execution.inlineTool,
										execution.onDispatch,
									)
									await execution.drain()
									const afterInline = read()
									if (afterInline?.status === "tool") {
										cursor = afterInline
										break
									}
									if (reattached === "missing") {
										if (
											afterInline?.status === "sending" &&
											afterInline.nativeReceipt?.result !== undefined
										) {
											response = afterInline.nativeReceipt.result
											logInfo("Recovered a recorded native step completion.")
										} else if (
											execution.inlineStatus.state === "tool_limit" ||
											toolLimitReached()
										) {
											return finish(toolLimitFailure())
										} else if (
											execution.inlineStatus.state === "paused" &&
											execution.inlineStatus.call !== undefined
										) {
											cursor = write({
												status: "tool",
												progress: liveProgress,
												...carriedThinking(previousThinking),
												call: execution.inlineStatus.call,
											})
											break
										} else {
											return finish(interruptedTurn)
										}
									} else {
										const handled = execution.resolveUnavailable(reattached)
										if (handled !== undefined) {
											if ("ok" in handled) {
												return handled
											}
											cursor = handled
											break
										}
										response = reattached
									}
								} else {
									return finish(interruptedTurn)
								}
							} else {
								await alarm()
								assertActive()
								const stepId = transport.kind === "native" ? crypto.randomUUID() : undefined
								write({
									status: "sending",
									progress: liveProgress,
									...carriedThinking(previousThinking),
									...(stepId === undefined ? {} : { nativeReceipt: { id: stepId } }),
								})
								await storage.sync()
								assertActive()
								const step = await projectStep(liveProgress, request, signal)
								outbound = step
								assertActive()
								const execution = createStepExecution(stepId)
								response = await transport.exchange(
									step,
									request,
									signal,
									segment,
									execution.record,
									liveProgress.protocol,
									execution.inlineTool,
									execution.onDispatch,
									stepId,
								)
								// The closed native relay admits no new inline calls. Drain work already
								// queued, including calls that have yet to write their tool cursor.
								await execution.drain()
								const afterInline = read()
								if (afterInline?.status === "tool") {
									cursor = afterInline
									break
								}
								const handled = execution.resolveUnavailable(response)
								if (handled !== undefined) {
									if ("ok" in handled) {
										return handled
									}
									cursor = handled
									break
								}
							}
							assertActive()
							if (toolLimitReached()) {
								return finish(toolLimitFailure())
							}
							if ("ok" in response) {
								const scope = liveProgress.protocol?.historyScopeDigest
								if (
									response.ok === true &&
									previousThinking !== undefined &&
									response.reply.stop_reason.type !== "refusal"
								) {
									const thinking =
										combineThinking(previousThinking, response.reply.thinking) ?? null
									return finish(
										{ ...response, reply: { ...response.reply, thinking } },
										scope,
										outbound,
									)
								}
								return finish(response, scope, outbound)
							}
							if (liveProgress.results.length >= transport.maximumCalls) {
								return finish(toolLimitFailure())
							}
							if (
								!liveProgress.prompt.tools.some(({ name }) => name === response.name) ||
								liveProgress.results.some(({ wire }) => wire.id === response.id)
							) {
								return finish(
									error(
										"tool_denied",
										"The harness requested an unavailable or repeated tool call.",
									),
								)
							}
							const { thinking, ...call }: typeof ToolCallWithThinking.Type = response
							cursor = write({
								status: "tool",
								progress: liveProgress,
								...carriedThinking(combineThinking(previousThinking, thinking)),
								call,
							})
							break
						}
						case "tool":
						case "paused": {
							const { call, progress } = cursor
							const thinking: string | undefined = cursor.thinking
							await alarm()
							await storage.sync()
							assertActive()
							const legacyDiscovery = legacyDiscoveryForStepCall(progress.prompt.tools, call.name)
							const resolution = await tools.call(
								request,
								{
									id: call.id,
									name: call.name,
									arguments: call.arguments,
									...(legacyDiscovery === undefined ? {} : { legacyDiscovery }),
								},
								signal,
							)
							assertActive()
							if (toolLimitReached()) {
								return finish(toolLimitFailure())
							}
							if (resolution.kind === "paused") {
								const action = cursor.status === "paused" ? cursor.action : resolution.action
								if (
									action.tool_use_id !== resolution.action.tool_use_id ||
									action.awaits !== resolution.action.awaits
								) {
									return finish(
										error("action_changed", "The pending tool action could not be recovered."),
									)
								}
								write({ status: "paused", progress, call, action, ...carriedThinking(thinking) })
								const paused = {
									ok: "paused" as const,
									calls: [action],
								}
								return paused
							}
							cursor = ready(
								{
									...progress,
									results: [
										...progress.results,
										{
											wire: transport.toolResult(
												call,
												resolution.result,
												resolution.truncated,
												progress.protocol,
											),
										},
									],
								},
								thinking,
							)
							break
						}
					}
				}
			} catch {
				return signal.aborted
					? finish(interruptedTurn)
					: finish(error("unavailable", "The harness step could not be completed."))
			}
		},
		abort: async (operationId) => {
			const key = stepAttemptKey(operationId)
			if (storage.kv.get<Cursor>(key)?.status !== "settled") {
				storage.kv.put(key, { status: "settled", outcome: interruptedTurn } satisfies Settled)
			}
			return true
		},
		alarm: async () => {},
	}
}
