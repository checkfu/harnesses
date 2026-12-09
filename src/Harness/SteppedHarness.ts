import { canonicalSessionOf } from "./RuntimeConversation.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { CustomHarnessRequest, CustomHarnessToolResultV2 } from "../Protocol/CustomHarness.ts"
import type { CustomHarnessToolResult } from "../Protocol/CustomHarness.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/Limits.ts"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import { NativeToolCall } from "../Protocol/Native.ts"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import {
	LEGACY_DISCLOSURE_UNAVAILABLE,
	legacyConnectorDeclarations,
} from "./LegacyConnectorDiscovery.ts"
import type { HarnessParkedCall, HarnessTurnOutcome, HarnessTurnRequest } from "./TurnContract.ts"
import { HarnessParkedCall as ParkedCall, HarnessSettledTurn } from "./TurnContract.ts"
import type { WorkspaceToolResult } from "../Workspace/Tools.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import type { HarnessTurnDriver } from "./HarnessTurn.ts"
import { toolError } from "./ToolActions.ts"
import type { makeHarnessToolActions } from "./ToolActions.ts"
import { toolLimitFailure } from "./ToolLimit.ts"
import { hasImages } from "./ImageInput.ts"

const RECOVERY_ALARM_DELAY_MS = 5000
const MAX_HISTORY_BYTES = 128 * 1024
const MAX_HISTORY_EXCHANGES = 16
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
export type StepRequest = Omit<CustomHarnessRequest, "version">

export type StepOutcome = typeof ToolCallWithThinking.Type | HarnessTurnOutcome
export const CustomStepProtocol = Schema.Struct({
	version: Schema.Literal(2),
	endpointDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
	images: Schema.optionalKey(Schema.Literal(true)),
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

type InlineStepToolExecutor = (
	call: ToolCall,
	signal: AbortSignal,
) => Promise<InlineStepToolOutcome>

interface StepTransport {
	readonly kind: "native" | "custom"
	readonly maximumCalls: number
	readonly prepareProtocol?: (signal: AbortSignal) => Promise<CustomStepProtocol | null>
	readonly validateProtocol?: (protocol: CustomStepProtocol) => Promise<boolean>
	readonly fits: (request: StepRequest, protocol?: CustomStepProtocol) => boolean
	readonly exchange: (
		request: StepRequest,
		turn: HarnessTurnRequest,
		signal: AbortSignal,
		segment: number,
		receipt?: (outcome: NativeStepReceipt) => Promise<void>,
		protocol?: CustomStepProtocol,
		inlineTool?: InlineStepToolExecutor,
		onInlineContinuationDispatch?: (toolResultId: string) => void,
	) => Promise<StepOutcome>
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
	prompt: CustomHarnessRequest.mapFields(Struct.omit(["version", "step", "tool_results"])),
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
	readonly history: (request: HarnessTurnRequest) => StepRequest["history"]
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

const requestOf = ({ prompt, results }: StepProgress): StepRequest => ({
	...prompt,
	step: results.length + 1,
	tool_results: results.map(({ wire }) => wire),
})

const boundedHistory = (history: StepRequest["history"]): StepRequest["history"] => {
	const kept: Array<StepRequest["history"][number]> = []
	let bytes = 0
	for (const exchange of history.slice(-MAX_HISTORY_EXCHANGES).reverse()) {
		const bounded = {
			user: truncateText(exchange.user, MAX_MESSAGE_TEXT_LENGTH),
			assistant: truncateText(exchange.assistant, MAX_MESSAGE_TEXT_LENGTH),
		}
		bytes += encoder.encode(JSON.stringify(bounded)).byteLength + 1
		if (bytes > MAX_HISTORY_BYTES) {
			break
		}
		kept.push(bounded)
	}
	return kept.reverse()
}

const attemptKey = (operationId: string) => `custom-attempt:${operationId}`

export const readCustomStepProtocol = (
	kv: Pick<StepStorage["kv"], "get">,
	operationId: string,
): CustomStepProtocol | undefined => {
	const saved = kv.get(attemptKey(operationId))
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
	const projectStep = async (
		progress: StepProgress,
		turn: HarnessTurnRequest,
		signal: AbortSignal,
	) => {
		const step = requestOf(progress)
		const project = tools.projectLegacyDiscovery
		const legacy = legacyConnectorDeclarations(progress.prompt.tools)
		if (legacy.size === 0) {
			return step
		}
		const tool_results = await Promise.all(
			step.tool_results.map(async (wire) => {
				const kind = legacy.get(wire.name)
				if (kind === undefined || wire.is_error) {
					return wire
				}
				const call = {
					type: "tool_call" as const,
					id: wire.id,
					name: wire.name,
					arguments: wire.arguments,
				}
				if (project === undefined) {
					return transport.toolResult(
						call,
						toolError(LEGACY_DISCLOSURE_UNAVAILABLE),
						undefined,
						progress.protocol,
					)
				}
				const current = await project(turn, call, kind, signal)
				if (
					current === undefined ||
					(!current.isError &&
						transport.toolResult(call, current, undefined, progress.protocol).text === wire.text)
				) {
					return wire
				}
				return transport.toolResult(
					call,
					toolError(LEGACY_DISCLOSURE_UNAVAILABLE),
					undefined,
					progress.protocol,
				)
			}),
		)
		return { ...step, tool_results }
	}

	return {
		submit: async () => {},
		settle: async (request, signal, segment = 1) => {
			const key = attemptKey(request.operationId)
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
			const finish = (outcome: HarnessTurnOutcome): HarnessTurnOutcome => {
				const current = read()
				return current?.status === "settled"
					? current.outcome
					: write({ status: "settled", outcome }).outcome
			}
			const assertActive = () => {
				signal.throwIfAborted()
				if (read()?.status === "settled") {
					throw new Error("The harness turn has settled.")
				}
			}
			const ready = (progress: StepProgress, thinking?: string): Cursor => {
				if (
					encoder.encode(JSON.stringify(progress)).byteLength > MAX_CURSOR_BYTES ||
					!transport.fits(requestOf(progress), progress.protocol)
				) {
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
				if (toolLimitReached()) return finish(toolLimitFailure())
				const savedProtocol =
					cursor !== undefined && "progress" in cursor ? cursor.progress.protocol : undefined
				if (savedProtocol !== undefined) {
					const valid = await transport.validateProtocol?.(savedProtocol)
					assertActive()
					if (valid !== true) {
						return finish(
							error("unavailable", "The custom harness endpoint changed during this turn."),
						)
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
							history: boundedHistory(options.history(request)),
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
							if (cursor.status === "sending") {
								if (cursor.nativeReceipt?.result === undefined) {
									return finish(interruptedTurn)
								}
								response = cursor.nativeReceipt.result
								console.info("Recovered a recorded native step completion.")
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
								assertActive()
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
								const inlineStatus: {
									state: "idle" | "paused" | "tool_limit"
									call: ToolCall | undefined
								} = { state: "idle", call: undefined }
								const inlineTool: InlineStepToolExecutor | undefined =
									stepId === undefined
										? undefined
										: (call, callSignal) => {
												const runInline = async (): Promise<InlineStepToolOutcome> => {
													assertActive()
													callSignal.throwIfAborted()
													if (
														toolLimitReached() ||
														liveProgress.results.length >= transport.maximumCalls
													) {
														inlineStatus.state = "tool_limit"
														return { kind: "tool_limit" }
													}
													if (
														!liveProgress.prompt.tools.some(({ name }) => name === call.name) ||
														liveProgress.results.some(({ wire }) => wire.id === call.id)
													) {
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
													const savedDiscovery = legacyConnectorDeclarations(
														liveProgress.prompt.tools,
													).get(call.name)
													const legacyDiscovery =
														savedDiscovery === "ambiguous" ? undefined : savedDiscovery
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
								response = await transport.exchange(
									step,
									request,
									signal,
									segment,
									record,
									liveProgress.protocol,
									inlineTool,
									(id) => {
										dispatchedToolResults.add(id)
									},
								)
								// The closed native relay admits no new inline calls. Drain work already
								// queued, including calls that have yet to write their tool cursor.
								await inlineChain
								assertActive()
								const afterInline = read()
								if (afterInline?.status === "tool") {
									cursor = afterInline
									break
								}
								if (
									"ok" in response &&
									!response.ok &&
									response.error._tag === "TurnFailed" &&
									response.error.error_type === "native_harness_unavailable"
								) {
									if (inlineStatus.state === "tool_limit" || toolLimitReached()) {
										return finish(toolLimitFailure())
									}
									if (inlineStatus.state === "paused" && inlineStatus.call !== undefined) {
										cursor = write({
											status: "tool",
											progress: liveProgress,
											...carriedThinking(previousThinking),
											call: inlineStatus.call,
										})
										break
									}
									if (liveProgress.results.length > initialResultCount) {
										const latestResult = liveProgress.results.at(-1)
										if (
											latestResult !== undefined &&
											dispatchedToolResults.has(latestResult.wire.id)
										) {
											return finish(interruptedTurn)
										}
										cursor = ready(liveProgress, previousThinking)
										break
									}
								}
							}
							assertActive()
							if (toolLimitReached()) return finish(toolLimitFailure())
							if ("ok" in response) {
								if (
									response.ok === true &&
									previousThinking !== undefined &&
									response.reply.stop_reason.type !== "refusal"
								) {
									const thinking =
										combineThinking(previousThinking, response.reply.thinking) ?? null
									return finish({ ...response, reply: { ...response.reply, thinking } })
								}
								return finish(response)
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
							const savedDiscovery = legacyConnectorDeclarations(progress.prompt.tools).get(
								call.name,
							)
							const legacyDiscovery = savedDiscovery === "ambiguous" ? undefined : savedDiscovery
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
							if (toolLimitReached()) return finish(toolLimitFailure())
							if (resolution.kind === "paused") {
								const action = cursor.status === "paused" ? cursor.action : resolution.action
								if (
									action.tool_use_id !== resolution.action.tool_use_id ||
									action.awaits !== resolution.action.awaits
								) {
									return finish(
										failedHarnessTurn(
											"custom_harness_action_changed",
											"The pending tool action could not be recovered.",
										),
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
			const key = attemptKey(operationId)
			if (storage.kv.get<Cursor>(key)?.status !== "settled") {
				storage.kv.put(key, { status: "settled", outcome: interruptedTurn } satisfies Settled)
			}
			return true
		},
		alarm: async () => {},
	}
}
