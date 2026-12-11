import { canonicalSessionOf } from "./RuntimeConversation.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { CustomHarnessRequestV2, CustomHarnessToolResultV2 } from "../Protocol/CustomHarness.ts"
import type { CustomHarnessToolResult } from "../Protocol/CustomHarness.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { MAX_THINKING_TEXT_LENGTH } from "../Protocol/ProtocolSchemas.ts"
import { NativeToolCall, NativeToolCalls } from "../Protocol/Native.ts"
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
export const INLINE_CURSOR_SPILL_THRESHOLD_BYTES = 512 * 1024
const MAX_CURSOR_SEGMENT_BYTES = 512 * 1024
export const stepResultSegmentKey = (operationId: string, segmentIndex: number) =>
	`custom-attempt-segment:${operationId}:${segmentIndex}`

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
const ToolCallsWithThinking = Schema.Struct({
	...NativeToolCalls.fields,
	thinking: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_THINKING_TEXT_LENGTH))),
})
const sameBatchReceipt = Schema.toEquivalence(ToolCallsWithThinking)

export type StepToolResult = CustomHarnessToolResult
export type StepRequest = Omit<CustomHarnessRequestV2, "version" | "images" | "tool_results"> & {
	readonly tool_results: CustomHarnessRequestV2["tool_results"]
	readonly readOnlyTools?: ReadonlyArray<string>
}

export type StepOutcome =
	| typeof ToolCallWithThinking.Type
	| typeof ToolCallsWithThinking.Type
	| HarnessTurnOutcome
export const CustomStepProtocol = Schema.Struct({
	version: Schema.Literal(2),
	endpointDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
	images: Schema.optionalKey(Schema.Literal(true)),
	historyScopeDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
})
export type CustomStepProtocol = typeof CustomStepProtocol.Type
const NativeStepReceipt = Schema.Union([ToolCallWithThinking, HarnessSettledTurn])
type NativeStepReceipt = typeof NativeStepReceipt.Type
export type NativeStepReceiptOutcome = NativeStepReceipt | typeof ToolCallsWithThinking.Type
const sameReceipt = Schema.toEquivalence(NativeStepReceipt)
export const NativeStepCheckpoint = Schema.Struct({
	id: Schema.String.check(Schema.isUUID()),
	result: Schema.optionalKey(NativeStepReceipt),
})
type NativeStepCheckpoint = typeof NativeStepCheckpoint.Type
interface NativeStepBatchCheckpoint {
	readonly id: string
	readonly result: typeof ToolCallsWithThinking.Type
}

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
		receipt?: (outcome: NativeStepReceiptOutcome) => Promise<void>,
		protocol?: CustomStepProtocol,
		inlineTool?: InlineStepToolExecutor,
		onInlineContinuationDispatch?: (toolResultIds: ReadonlyArray<string>) => void,
		stepId?: string,
	) => Promise<StepOutcome>
	readonly reattach?: (
		stepId: string,
		request: StepRequest,
		turn: HarnessTurnRequest,
		signal: AbortSignal,
		segment: number,
		receipt?: (outcome: NativeStepReceiptOutcome) => Promise<void>,
		inlineTool?: InlineStepToolExecutor,
		onInlineContinuationDispatch?: (toolResultIds: ReadonlyArray<string>) => void,
	) => Promise<StepOutcome | "missing">
	readonly toolResult: (
		call: ToolCall,
		result: WorkspaceToolResult,
		truncated?: true,
		protocol?: CustomStepProtocol,
	) => StepToolResult
	readonly onTurnCompleted?: (
		turn: HarnessTurnRequest,
		step: StepRequest,
		replyText: string,
	) => void
}

type RawObject = WorkerObjectState
type StepStorage = Pick<RawObject["storage"], "setAlarm" | "sync"> & {
	readonly transactionSync?: RawObject["storage"]["transactionSync"]
	readonly kv: Pick<RawObject["storage"]["kv"], "get" | "put">
}

interface StepProgress {
	readonly prompt: Omit<StepRequest, "step" | "tool_results">
	readonly protocol?: CustomStepProtocol
	readonly results: ReadonlyArray<{
		readonly wire: StepToolResult
		readonly taskId?: number
	}>
	readonly resultSegments?: number
}

type Settled = { readonly status: "settled"; readonly outcome: HarnessTurnOutcome }
type ActiveCursor = (
	| { readonly status: "ready"; readonly progress: StepProgress }
	| {
			readonly status: "sending"
			readonly progress: StepProgress
			readonly nativeReceipt?: NativeStepCheckpoint
			readonly nativeBatchReceipt?: NativeStepBatchCheckpoint
			readonly inFlightTools?: ReadonlyArray<ToolCall>
	  }
	| {
			readonly status: "tool"
			readonly progress: StepProgress
			readonly call: ToolCall
			readonly calls?: ReadonlyArray<ToolCall>
	  }
	| {
			readonly status: "paused"
			readonly progress: StepProgress
			readonly call: ToolCall
			readonly action: HarnessParkedCall
			readonly calls?: ReadonlyArray<ToolCall>
			readonly actions?: ReadonlyArray<HarnessParkedCall>
	  }
) & { readonly thinking?: string }
type Cursor = ActiveCursor | { readonly status: "started" } | Settled
export const StepResultSegment = Schema.Array(
	Schema.Struct({
		wire: CustomHarnessToolResultV2.mapFields(Struct.omit(["content"])),
		taskId: Schema.optionalKey(Schema.Int),
	}),
)
type StepResultSegmentEntry = (typeof StepResultSegment.Type)[number]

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
	resultSegments: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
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
	toolLimit: boolean
	readonly pausedCalls: Array<ToolCall>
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
	const atomic = <A>(fn: () => A): A =>
		storage.transactionSync === undefined ? fn() : storage.transactionSync(fn)
	const alarm = () => storage.setAlarm(Date.now() + RECOVERY_ALARM_DELAY_MS)
	const fits = (progress: StepProgress) => {
		const inlineBytes = encoder.encode(JSON.stringify(progress)).byteLength
		const envelopeFits =
			inlineBytes <= MAX_CURSOR_BYTES ||
			encoder.encode(JSON.stringify({ ...progress, results: [], resultSegments: 1 })).byteLength <=
				MAX_CURSOR_BYTES
		return envelopeFits && transport.fits(requestOf(progress), progress.protocol)
	}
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
			const hydrateProgress = (progress: StepProgress): StepProgress | undefined => {
				if (progress.resultSegments === undefined) {
					return progress
				}
				const results: Array<StepResultSegmentEntry> = []
				for (let index = 0; index < progress.resultSegments; index += 1) {
					const segment = storage.kv.get<unknown>(stepResultSegmentKey(request.operationId, index))
					if (!Array.isArray(segment)) {
						return undefined
					}
					for (const item of segment as ReadonlyArray<StepResultSegmentEntry>) {
						results.push(item)
					}
				}
				return { ...progress, results }
			}
			const unwrapStored = (raw: StoredCursor | undefined): Cursor | undefined => {
				if (raw === undefined) {
					return undefined
				}
				const unwrapped: Cursor =
					raw.status === "started" && isCustomStepV2Cursor(raw) ? raw.v2 : raw
				if (!("progress" in unwrapped) || unwrapped.progress.resultSegments === undefined) {
					return unwrapped
				}
				const hydrated = hydrateProgress(unwrapped.progress)
				return hydrated === undefined ? { status: "started" } : { ...unwrapped, progress: hydrated }
			}
			const read = (): Cursor | undefined => unwrapStored(storage.kv.get<StoredCursor>(key))
			const spillResults = (results: StepProgress["results"]): number => {
				const segments: Array<Array<StepProgress["results"][number]>> = []
				let current: Array<StepProgress["results"][number]> = []
				let currentBytes = 2
				for (const item of results) {
					const itemBytes = encoder.encode(JSON.stringify(item)).byteLength + 1
					if (current.length > 0 && currentBytes + itemBytes > MAX_CURSOR_SEGMENT_BYTES) {
						segments.push(current)
						current = [item]
						currentBytes = 2 + itemBytes
					} else {
						current.push(item)
						currentBytes += itemBytes
					}
				}
				if (current.length > 0) {
					segments.push(current)
				}
				for (let index = 0; index < segments.length; index += 1) {
					storage.kv.put(stepResultSegmentKey(request.operationId, index), segments[index])
				}
				return segments.length
			}
			const write = <State extends Cursor>(state: State) => {
				let persistable: Cursor = state
				if ("progress" in state) {
					const inlineBytes = encoder.encode(JSON.stringify(state.progress)).byteLength
					if (
						state.progress.results.length > 0 &&
						(inlineBytes > INLINE_CURSOR_SPILL_THRESHOLD_BYTES ||
							state.progress.resultSegments !== undefined)
					) {
						const segmentCount = spillResults(state.progress.results)
						persistable = {
							...state,
							progress: {
								...state.progress,
								results: [],
								resultSegments: segmentCount,
							},
						}
					} else if (state.progress.resultSegments !== undefined) {
						const { resultSegments: _clear, ...withoutSegments } = state.progress
						persistable = { ...state, progress: withoutSegments }
					}
				}
				// Legacy hosts already interrupt "started" cursors without redispatching.
				const stored =
					"progress" in persistable && persistable.progress.protocol !== undefined
						? { status: "started" as const, v2: persistable }
						: persistable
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
					step !== undefined
				) {
					const portable = new Set(nonLegacyToolResultIds(step.tools, step.tool_results))
					const portableStep = {
						...step,
						tool_results: step.tool_results.filter(({ id }) => portable.has(id)),
					}
					if (scope !== undefined) {
						rememberToolHistory(storage.kv, request.turn, scope, portableStep)
					}
					transport.onTurnCompleted?.(request, portableStep, outcome.reply.text)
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
				const inlineBytes = encoder.encode(JSON.stringify(progress)).byteLength
				if (inlineBytes > MAX_CURSOR_BYTES) {
					const history = textOnlyStepHistory(progress.prompt.history)
					if (history !== progress.prompt.history) {
						const reduced = { ...progress, prompt: { ...progress.prompt, history } }
						if (fits(reduced)) {
							return write({ status: "ready", progress: reduced, ...carriedThinking(thinking) })
						}
					}
				}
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
			let cursor: Cursor | undefined = read()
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
					const readOnlyTools =
						transport.kind === "native"
							? declarations
									.filter((tool) => tool.readOnlyHint === true || tool.parallel === true)
									.map(({ name }) => name)
							: []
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
							...(readOnlyTools.length === 0 ? {} : { readOnlyTools }),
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
							const writeToolCursor = (
								calls: ReadonlyArray<ToolCall>,
								thinking: string | undefined,
							): Cursor => {
								const firstCall = calls[0]
								if (firstCall === undefined) {
									return ready(liveProgress, thinking)
								}
								return write({
									status: "tool",
									progress: liveProgress,
									...carriedThinking(thinking),
									call: firstCall,
									...(calls.length > 1 ? { calls } : {}),
								})
							}
							const createStepExecution = (
								stepId: string | undefined,
								initialInFlight: ReadonlyArray<ToolCall> = [],
							) => {
								const inFlightToolsMap = new Map<string, ToolCall>(
									initialInFlight.map((call) => [call.id, call]),
								)
								const persistSendingCursor = () => {
									if (stepId === undefined) {
										return
									}
									atomic(() => {
										const current = read()
										if (current?.status === "settled") {
											return
										}
										const existingReceipt =
											current?.status === "sending" && current.nativeReceipt?.id === stepId
												? current.nativeReceipt
												: { id: stepId }
										const existingBatch =
											current?.status === "sending" && current.nativeBatchReceipt?.id === stepId
												? current.nativeBatchReceipt
												: undefined
										const activeInFlight = [...inFlightToolsMap.values()]
										write({
											status: "sending",
											progress: liveProgress,
											...carriedThinking(previousThinking),
											nativeReceipt: existingReceipt,
											...(existingBatch === undefined ? {} : { nativeBatchReceipt: existingBatch }),
											...(activeInFlight.length === 0 ? {} : { inFlightTools: activeInFlight }),
										})
									})
								}
								const record =
									stepId === undefined
										? undefined
										: async (receipt: NativeStepReceiptOutcome) => {
												assertActive()
												atomic(() => {
													const current = read()
													if (
														current?.status !== "sending" ||
														current.nativeReceipt?.id !== stepId
													) {
														throw new Error("The native step lost its saved request.")
													}
													if ("type" in receipt && receipt.type === "tool_calls") {
														if (current.nativeReceipt.result !== undefined) {
															throw new Error("The native step returned a different receipt.")
														}
														if (
															current.nativeBatchReceipt !== undefined &&
															!sameBatchReceipt(current.nativeBatchReceipt.result, receipt)
														) {
															throw new Error("The native step returned a different receipt.")
														}
														if (current.nativeBatchReceipt === undefined) {
															write({
																...current,
																nativeBatchReceipt: { id: stepId, result: receipt },
															})
														}
														return
													}
													if (current.nativeBatchReceipt !== undefined) {
														throw new Error("The native step returned a different receipt.")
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
												})
												await storage.sync()
											}
								const inStepResultIds = new Set<string>()
								const dispatchedToolResults = new Set<string>()
								const inFlightInline = new Map<
									string,
									{ readonly call: ToolCall; readonly promise: Promise<InlineStepToolOutcome> }
								>()
								const inlineStatus: InlineStatus = { toolLimit: false, pausedCalls: [] }
								const inlineTool: InlineStepToolExecutor | undefined =
									stepId === undefined
										? undefined
										: (call, callSignal) => {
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
														return Promise.resolve({
															kind: "result",
															wire: existing.wire,
															result: {
																content: [{ type: "text", text: existing.wire.text }],
																isError: existing.wire.is_error,
															},
															...(existing.wire.truncated === undefined
																? {}
																: { truncated: existing.wire.truncated }),
														})
													}
													return Promise.reject(
														new Error(
															"The harness requested an unavailable or repeated tool call.",
														),
													)
												}
												const activeCall = inFlightInline.get(call.id)
												if (activeCall !== undefined) {
													if (
														activeCall.call.name === call.name &&
														Equal.equals(activeCall.call.arguments, call.arguments)
													) {
														return activeCall.promise
													}
													return Promise.reject(
														new Error(
															"The harness requested an unavailable or repeated tool call.",
														),
													)
												}
												if (
													toolLimitReached() ||
													liveProgress.results.length +
														inFlightInline.size +
														inlineStatus.pausedCalls.length >=
														transport.maximumCalls
												) {
													inlineStatus.toolLimit = true
													return Promise.resolve({ kind: "tool_limit" })
												}
												if (!liveProgress.prompt.tools.some(({ name }) => name === call.name)) {
													return Promise.reject(
														new Error(
															"The harness requested an unavailable or repeated tool call.",
														),
													)
												}
												const runInline = async (): Promise<InlineStepToolOutcome> => {
													try {
														await alarm()
														assertActive()
														inFlightToolsMap.set(call.id, call)
														persistSendingCursor()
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
														inFlightToolsMap.delete(call.id)
														if (toolLimitReached()) {
															inlineStatus.toolLimit = true
															persistSendingCursor()
															await storage.sync()
															return { kind: "tool_limit" }
														}
														if (resolution.kind === "paused") {
															if (!inlineStatus.pausedCalls.some((c) => c.id === call.id)) {
																inlineStatus.pausedCalls.push(call)
															}
															persistSendingCursor()
															await storage.sync()
															return { kind: "paused" }
														}
														const wire = transport.toolResult(
															call,
															resolution.result,
															resolution.truncated,
															liveProgress.protocol,
														)
														if (!liveProgress.results.some((entry) => entry.wire.id === wire.id)) {
															liveProgress = {
																...liveProgress,
																results: [...liveProgress.results, { wire }],
															}
														}
														inStepResultIds.add(call.id)
														persistSendingCursor()
														await storage.sync()
														return {
															kind: "result",
															wire,
															result: resolution.result,
															...(resolution.truncated === undefined
																? {}
																: { truncated: resolution.truncated }),
														}
													} finally {
														inFlightInline.delete(call.id)
													}
												}
												const promise = runInline()
												inFlightInline.set(call.id, { call, promise })
												return promise
											}
								const pendingCalls = (): ReadonlyArray<ToolCall> => {
									const seen = new Set(liveProgress.results.map(({ wire }) => wire.id))
									const merged: Array<ToolCall> = []
									for (const call of [...inlineStatus.pausedCalls, ...inFlightToolsMap.values()]) {
										if (seen.has(call.id)) {
											continue
										}
										seen.add(call.id)
										merged.push(call)
									}
									return merged
								}
								return {
									record,
									inlineTool,
									onDispatch: (ids: ReadonlyArray<string>) => {
										for (const id of ids) {
											dispatchedToolResults.add(id)
										}
									},
									drain: async () => {
										while (inFlightInline.size > 0) {
											await Promise.allSettled(
												[...inFlightInline.values()].map(({ promise }) => promise),
											)
										}
										assertActive()
									},
									pendingCalls,
									hasUndispatchedResult: (): boolean =>
										[...inStepResultIds].some((id) => !dispatchedToolResults.has(id)),
									resolveUnavailable: (
										candidate: StepOutcome,
									): HarnessTurnOutcome | Cursor | undefined => {
										if (
											"ok" in candidate &&
											!candidate.ok &&
											candidate.error._tag === "TurnFailed" &&
											candidate.error.error_type === "native_harness_unavailable"
										) {
											if (inlineStatus.toolLimit || toolLimitReached()) {
												return finish(toolLimitFailure())
											}
											const pending = pendingCalls()
											if (pending.length > 0) {
												return writeToolCursor(pending, previousThinking)
											}
											if (inStepResultIds.size > 0) {
												if (![...inStepResultIds].some((id) => !dispatchedToolResults.has(id))) {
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
								} else if (cursor.nativeBatchReceipt !== undefined) {
									response = cursor.nativeBatchReceipt.result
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
									const execution = createStepExecution(stepId, cursor.inFlightTools ?? [])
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
											afterInline?.status === "sending" &&
											afterInline.nativeBatchReceipt !== undefined
										) {
											response = afterInline.nativeBatchReceipt.result
											logInfo("Recovered a recorded native step completion.")
										} else if (execution.inlineStatus.toolLimit || toolLimitReached()) {
											return finish(toolLimitFailure())
										} else {
											const pending = execution.pendingCalls()
											if (pending.length > 0) {
												cursor = writeToolCursor(pending, previousThinking)
												break
											}
											if (execution.hasUndispatchedResult()) {
												cursor = ready(liveProgress, previousThinking)
												break
											}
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
								} else if (cursor.inFlightTools !== undefined && cursor.inFlightTools.length > 0) {
									const remaining: ReadonlyArray<ToolCall> = cursor.inFlightTools.filter(
										(call) => !liveProgress.results.some(({ wire }) => wire.id === call.id),
									)
									cursor =
										remaining.length > 0
											? writeToolCursor(remaining, previousThinking)
											: ready(liveProgress, previousThinking)
									break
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
								const completedStep =
									outbound === undefined
										? undefined
										: {
												...outbound,
												tool_results: liveProgress.results.map(({ wire }) => wire),
											}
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
										completedStep,
									)
								}
								return finish(response, scope, completedStep)
							}
							const incomingThinking = response.thinking
							const rawCalls: ReadonlyArray<ToolCall> =
								response.type === "tool_calls"
									? response.calls.map((c) => ({
											type: "tool_call" as const,
											id: c.id,
											name: c.name,
											arguments: c.arguments,
										}))
									: [
											{
												type: "tool_call" as const,
												id: response.id,
												name: response.name,
												arguments: response.arguments,
											},
										]
							if (rawCalls.length === 0) {
								return finish(
									error(
										"tool_denied",
										"The harness requested an unavailable or repeated tool call.",
									),
								)
							}
							const seenBatchIds = new Set<string>()
							const pendingCalls: Array<ToolCall> = []
							for (const call of rawCalls) {
								if (
									seenBatchIds.has(call.id) ||
									!liveProgress.prompt.tools.some(({ name }) => name === call.name)
								) {
									return finish(
										error(
											"tool_denied",
											"The harness requested an unavailable or repeated tool call.",
										),
									)
								}
								seenBatchIds.add(call.id)
								const existing = liveProgress.results.find(({ wire }) => wire.id === call.id)
								if (existing !== undefined) {
									if (
										response.type === "tool_calls" &&
										existing.wire.name === call.name &&
										Equal.equals(existing.wire.arguments, call.arguments)
									) {
										continue
									}
									return finish(
										error(
											"tool_denied",
											"The harness requested an unavailable or repeated tool call.",
										),
									)
								}
								pendingCalls.push(call)
							}
							const nextThinking = combineThinking(previousThinking, incomingThinking)
							if (pendingCalls.length === 0) {
								cursor = ready(liveProgress, nextThinking)
								break
							}
							if (liveProgress.results.length + pendingCalls.length > transport.maximumCalls) {
								return finish(toolLimitFailure())
							}
							cursor = writeToolCursor(pendingCalls, nextThinking)
							break
						}
						case "tool":
						case "paused": {
							const { progress } = cursor
							const thinking: string | undefined = cursor.thinking
							const pendingCalls: ReadonlyArray<ToolCall> =
								cursor.calls !== undefined && cursor.calls.length > 0 ? cursor.calls : [cursor.call]
							const priorActions = new Map<string, HarnessParkedCall>()
							if (cursor.status === "paused") {
								const savedActions =
									cursor.actions !== undefined && cursor.actions.length > 0
										? cursor.actions
										: [cursor.action]
								for (const action of savedActions) {
									priorActions.set(action.tool_use_id, action)
								}
							}
							await alarm()
							await storage.sync()
							assertActive()
							const outcomes = await Promise.all(
								pendingCalls.map(async (call) => {
									const legacyDiscovery = legacyDiscoveryForStepCall(
										progress.prompt.tools,
										call.name,
									)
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
									return { call, resolution }
								}),
							)
							assertActive()
							if (toolLimitReached()) {
								return finish(toolLimitFailure())
							}
							const completedResults: Array<{ readonly wire: StepToolResult }> = []
							const stillPausedCalls: Array<ToolCall> = []
							const stillPausedActions: Array<HarnessParkedCall> = []
							for (const { call, resolution } of outcomes) {
								if (resolution.kind === "paused") {
									if (cursor.status === "paused") {
										const priorById = priorActions.get(resolution.action.tool_use_id)
										const progressedSubagent =
											priorById === undefined &&
											resolution.action.subagent_id !== undefined &&
											[...priorActions.values()].some(
												(saved) => saved.subagent_id === resolution.action.subagent_id,
											)
										if (progressedSubagent) {
											stillPausedCalls.push(call)
											stillPausedActions.push(resolution.action)
										} else {
											const prior =
												priorById ?? (pendingCalls.length === 1 ? cursor.action : undefined)
											if (
												prior === undefined ||
												prior.tool_use_id !== resolution.action.tool_use_id ||
												prior.awaits !== resolution.action.awaits
											) {
												return finish(
													error(
														"action_changed",
														"The pending tool action could not be recovered.",
													),
												)
											}
											stillPausedCalls.push(call)
											stillPausedActions.push(prior)
										}
									} else {
										stillPausedCalls.push(call)
										stillPausedActions.push(resolution.action)
									}
								} else {
									completedResults.push({
										wire: transport.toolResult(
											call,
											resolution.result,
											resolution.truncated,
											progress.protocol,
										),
									})
								}
							}
							const nextProgress: StepProgress =
								completedResults.length === 0
									? progress
									: { ...progress, results: [...progress.results, ...completedResults] }
							const [firstCall] = stillPausedCalls
							const [firstAction] = stillPausedActions
							if (
								stillPausedCalls.length > 0 &&
								firstCall !== undefined &&
								firstAction !== undefined
							) {
								write({
									status: "paused",
									progress: nextProgress,
									call: firstCall,
									action: firstAction,
									...(stillPausedCalls.length > 1
										? { calls: stillPausedCalls, actions: stillPausedActions }
										: {}),
									...carriedThinking(thinking),
								})
								return {
									ok: "paused" as const,
									calls: stillPausedActions,
								}
							}
							cursor = ready(nextProgress, thinking)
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
