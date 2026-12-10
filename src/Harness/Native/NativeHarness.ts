import { truncateText } from "../../Protocol/TextBounds.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "../../Protocol/Limits.ts"
import type { WorkerObjectState } from "../../Protocol/Cloudflare.ts"
import { nativeStepReceiptToken, NativeStepImagesUnsupported } from "../../Protocol/Native.ts"
import type {
	NativeInlineToolContentPart,
	NativeInlineToolRequest,
	NativeInlineToolResponse,
	NativeObservedTool,
	NativeStepDispatch,
	NativeStepRequest,
	NativeStepResult,
} from "../../Protocol/Native.ts"
import { addModelUsage } from "@checkfu/sdk/Schemas"
import type { ModelUsage } from "@checkfu/sdk/Schemas"
import { hasImages } from "../ImageInput.ts"
import type { HarnessTurnRequest } from "../TurnContract.ts"
import type { StartRuntimePreview } from "../TurnPreviews.ts"
import { openSteppedHarness } from "../SteppedHarness.ts"
import type { NativeStepReceipt, StepToolResult, SteppedHarnessContext } from "../SteppedHarness.ts"
import { modelToolContent, modelToolText } from "../HarnessTools.ts"
import type { WorkspaceToolResult } from "../../Workspace/Tools.ts"
import type { HarnessToolHost } from "../HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn, rejectedModelCredential } from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import type { makeHarnessToolActions } from "../ToolActions.ts"
import type { ModelPricingSnapshot } from "../../Protocol/Pricing.ts"
import type { NativeModelBinding } from "./NativeModel.ts"
import type { NativeChatBinding } from "./NativeChat.ts"
import type { makeNativeRelay } from "./NativeRelay.ts"
import { BUILTIN_TOOL_NAMES, builtinPermission } from "../../Protocol/BuiltinTools.ts"
import { NATIVE_BUILTIN_WORKSPACE_TOOLS } from "./CheckfuMcp.ts"
import { createObservedToolLedger } from "./ObservedTools.ts"
import type { ObservedToolLedger } from "./ObservedTools.ts"

const NATIVE_OBSERVED_TASK_ID_START = 100_001
const NATIVE_OBSERVED_TOOL_LIMIT = 1_000
const PERSISTENT_CLAUDE_SESSION_KEY = "native-claude-session"
const PERSISTENT_CODEX_THREAD_KEY = "native-codex-thread"
const PERSISTENT_GROK_SESSION_KEY = "native-grok-session"
const PERSISTENT_ANTIGRAVITY_SESSION_KEY = "native-antigravity-session"

type RawObject = WorkerObjectState
type NativeLease = ReturnType<ReturnType<typeof makeNativeRelay>["open"]>
const sessionKey = (operation: string) => `native-session:${operation}`
const usageKey = (operation: string, segment: number) => `native-usage:${operation}:${segment}`
const zeroUsage = { input_tokens: 0, output_tokens: 0 }

const outcomeOf = (
	response: NativeStepResult | undefined,
	lease: NativeLease,
): NativeStepReceipt => {
	if (lease.credentialRejected()) {
		return rejectedModelCredential()
	}
	if (lease.imagesRejected()) {
		return failedHarnessTurn(
			"native_harness_image_rejected",
			"The harness could not send all the attached images. Check the supported formats and dimensions, and try again.",
		)
	}
	const ending = lease.ending()
	if (ending?.type === "refusal") {
		return {
			ok: true,
			reply: {
				thinking: null,
				text: ending.text,
				...(ending.truncated === undefined ? {} : { truncated: ending.truncated }),
				...zeroUsage,
				stop_reason: { type: "refusal" },
			},
		}
	}
	if (response === undefined) {
		throw new Error("The native step did not return a result.")
	}
	const thinking = lease.thinking()
	if (response.type === "reply") {
		const text = truncateText(response.text, MAX_MESSAGE_TEXT_LENGTH)
		const startedAt = lease.previewOrigin(response.text)
		return {
			ok: true,
			reply: {
				...(startedAt === undefined ? {} : { response_started_at: startedAt }),
				thinking: thinking ?? null,
				text,
				...(ending?.type === "output_limit" || text !== response.text
					? { truncated: true as const }
					: {}),
				...zeroUsage,
				stop_reason: { type: "end_turn" },
			},
		}
	}
	return thinking === undefined ? response : { ...response, thinking }
}

export const openNativeHarness = (options: {
	readonly harness: NativeStepRequest["harness"]
	readonly binding: NativeModelBinding | NativeChatBinding
	readonly pricing: ModelPricingSnapshot
	readonly outputTokenLimit?: number
	readonly send: (step: NativeStepDispatch, signal: AbortSignal) => Promise<NativeStepResult>
	readonly ctx: RawObject
	readonly first: HarnessTurnRequest
	readonly tools: HarnessToolHost
	readonly startPreview?: StartRuntimePreview
	readonly relay: ReturnType<typeof makeNativeRelay>
	readonly history: SteppedHarnessContext["history"]
	readonly toolLimitReached?: SteppedHarnessContext["toolLimitReached"]
	readonly restoreWorkspace: ReturnType<typeof makeHarnessToolActions>["restoreWorkspace"]
	readonly stepToolImages?: ReturnType<typeof makeHarnessToolActions>["stepToolImages"]
	readonly nativeWorkspaceDir?: string
	readonly g2Native?: {
		readonly enabled?: boolean
		readonly workspaceDir?: string
		readonly allowWebSearch?: boolean
	}
}): HarnessTurnDriver => {
	const { storage } = options.ctx
	const g2Enabled =
		options.first.repliesOnly !== true &&
		(options.g2Native?.enabled ?? options.nativeWorkspaceDir !== undefined)
	const claudeG2Enabled = options.harness === "claude-code" && g2Enabled
	const codexG2Enabled = options.harness === "codex" && g2Enabled
	const grokG2Enabled = options.harness === "grok-build" && g2Enabled
	const antigravityG2Enabled = options.harness === "antigravity" && g2Enabled
	const workspaceDir = options.nativeWorkspaceDir ?? options.g2Native?.workspaceDir ?? "/workspace"
	const observedByOperation = new Map<string, ObservedToolLedger>()
	const ledgerFor = (operation: string, turn: number): ObservedToolLedger => {
		const existing = observedByOperation.get(operation)
		if (existing !== undefined) return existing
		const created = createObservedToolLedger(
			turn,
			undefined,
			NATIVE_OBSERVED_TOOL_LIMIT,
			NATIVE_OBSERVED_TASK_ID_START,
		)
		observedByOperation.set(operation, created)
		return created
	}
	const persistentClaudeSession = () => storage.kv.get<string>(PERSISTENT_CLAUDE_SESSION_KEY)
	const persistentCodexThread = () => storage.kv.get<string>(PERSISTENT_CODEX_THREAD_KEY)
	const persistentGrokSession = () => storage.kv.get<string>(PERSISTENT_GROK_SESSION_KEY)
	const persistentAntigravitySession = () =>
		storage.kv.get<string>(PERSISTENT_ANTIGRAVITY_SESSION_KEY)
	const retainedSession = (operation: string) => storage.kv.get<string>(sessionKey(operation))
	const usage = (operation: string, segment: number): ModelUsage =>
		storage.kv.get<ModelUsage>(usageKey(operation, segment)) ?? zeroUsage
	const { pricing } = options
	const toolContent = (turn: HarnessTurnRequest, results: ReadonlyArray<StepToolResult>) => {
		const images = options.stepToolImages?.(
			turn,
			results.map(({ id }) => id),
		)
		const content = new Map<string, WorkspaceToolResult>()
		for (const result of results) {
			const projected = images?.get(result.id)
			if (projected === undefined) continue
			const output = { content: projected.content, isError: result.is_error }
			content.set(result.id, {
				...output,
				content: modelToolContent(
					output,
					projected.truncated || result.truncated === true ? true : undefined,
				),
			})
		}
		return content
	}
	const resetPersistentSessions = () => {
		const claudeSession = persistentClaudeSession()
		if (claudeSession !== undefined) {
			options.relay.clear(claudeSession)
			storage.kv.delete(PERSISTENT_CLAUDE_SESSION_KEY)
		}
		storage.kv.delete(PERSISTENT_CODEX_THREAD_KEY)
		storage.kv.delete(PERSISTENT_GROK_SESSION_KEY)
		storage.kv.delete(PERSISTENT_ANTIGRAVITY_SESSION_KEY)
	}
	const closeTranscript = (operation: string, resetPersistent = false) => {
		if (claudeG2Enabled || g2Enabled) {
			if (resetPersistent) {
				resetPersistentSessions()
			}
			return
		}
		const session = retainedSession(operation)
		if (session !== undefined) {
			options.relay.clear(session)
			storage.kv.delete(sessionKey(operation))
		}
	}
	const driver = openSteppedHarness(
		{
			ctx: options.ctx,
			first: options.first,
			tools: options.tools,
			history: options.history,
			...(options.toolLimitReached === undefined
				? {}
				: { toolLimitReached: options.toolLimitReached }),
			restoreWorkspace: options.restoreWorkspace,
		},
		{
			kind: "native",
			maximumCalls: MAX_TOOL_CALLS_PER_TURN,
			fits: () => true,
			toolResult: (call, result, truncated) => ({
				id: call.id,
				name: call.name,
				arguments: call.arguments,
				text: modelToolText(result, truncated),
				is_error: result.isError,
				...(truncated === undefined ? {} : { truncated }),
			}),
			exchange: async (
				prompt,
				turn,
				signal,
				segment,
				recordReceipt,
				_protocol,
				inlineTool,
				onInlineContinuationDispatch,
			) => {
				await options.relay.recoverUsage()
				signal.throwIfAborted()
				if (
					g2Enabled &&
					turn.unpublishedOperationIds.length > 0 &&
					prompt.tool_results.length === 0
				) {
					const staleClaude = persistentClaudeSession()
					if (staleClaude !== undefined) {
						options.relay.clear(staleClaude)
						storage.kv.delete(PERSISTENT_CLAUDE_SESSION_KEY)
					}
					storage.kv.delete(PERSISTENT_CODEX_THREAD_KEY)
					storage.kv.delete(PERSISTENT_GROK_SESSION_KEY)
					storage.kv.delete(PERSISTENT_ANTIGRAVITY_SESSION_KEY)
					await storage.sync()
				}
				const effort = turn.effort
				const images = hasImages(turn.images) ? turn.images : undefined
				const disabledBuiltins = g2Enabled
					? BUILTIN_TOOL_NAMES.filter(
							(name) =>
								NATIVE_BUILTIN_WORKSPACE_TOOLS.has(name) &&
								builtinPermission(turn.builtins, name) !== "allow",
						)
					: []
				const offeredTools = g2Enabled
					? prompt.tools.filter(
							(tool) =>
								!NATIVE_BUILTIN_WORKSPACE_TOOLS.has(tool.name) ||
								builtinPermission(turn.builtins, tool.name) === "ask",
						)
					: prompt.tools
				const common = {
					turn: turn.turn,
					...(effort === undefined ? {} : { effort }),
					model:
						options.binding.format === "chat-completions" ? options.binding.model : prompt.model,
					instructions: [prompt.system, prompt.system_context].filter(Boolean).join("\n\n"),
					input: prompt.input,
					history: prompt.history.flatMap(({ user, assistant }) => [
						{ role: "user" as const, text: user },
						{ role: "assistant" as const, text: assistant },
					]),
					tools: offeredTools,
					results: prompt.tool_results.map(({ id, name, arguments: args, text, is_error }) => ({
						id,
						name,
						arguments: args,
						text,
						isError: is_error,
					})),
					...(disabledBuiltins.length > 0 ? { disabledBuiltins } : {}),
				}
				const existingPersistentSession = claudeG2Enabled ? persistentClaudeSession() : undefined
				const existingCodexThread = codexG2Enabled ? persistentCodexThread() : undefined
				const existingGrokSession = grokG2Enabled ? persistentGrokSession() : undefined
				const existingAntigravitySession = antigravityG2Enabled
					? persistentAntigravitySession()
					: undefined
				const allowWebSearch = turn.allowWebSearch ?? options.g2Native?.allowWebSearch === true
				const engine =
					options.harness === "claude-code"
						? claudeG2Enabled
							? {
									harness: options.harness,
									nativeSession: existingPersistentSession ?? crypto.randomUUID(),
									nativeTools: true as const,
									workspaceDir,
									allowWebSearch,
									...(existingPersistentSession !== undefined
										? { resumeNativeSession: true as const }
										: {}),
								}
							: {
									harness: options.harness,
									nativeSession: retainedSession(turn.operationId) ?? crypto.randomUUID(),
								}
						: options.harness === "codex" && codexG2Enabled
							? {
									harness: options.harness,
									nativeTools: true as const,
									workspaceDir,
									allowWebSearch,
									...(existingCodexThread === undefined
										? {}
										: { codexThreadId: existingCodexThread }),
								}
							: options.harness === "grok-build" && grokG2Enabled
								? {
										harness: options.harness,
										nativeTools: true as const,
										workspaceDir,
										allowWebSearch,
										...(existingGrokSession === undefined
											? {}
											: { grokSessionId: existingGrokSession }),
									}
								: options.harness === "antigravity" && antigravityG2Enabled
									? {
											harness: options.harness,
											nativeTools: true as const,
											workspaceDir,
											allowWebSearch,
											...(existingAntigravitySession === undefined
												? {}
												: { antigravityConversationId: existingAntigravitySession }),
										}
									: { harness: options.harness }
				if ("nativeSession" in engine && engine.nativeSession !== undefined) {
					if (claudeG2Enabled) {
						storage.kv.put(PERSISTENT_CLAUDE_SESSION_KEY, engine.nativeSession)
					} else {
						storage.kv.put(sessionKey(turn.operationId), engine.nativeSession)
					}
					await storage.sync()
				}
				const observedLedger = g2Enabled ? ledgerFor(turn.operationId, turn.turn) : undefined
				const recordObservedTool = (tool: NativeObservedTool) => {
					if (observedLedger === undefined || observedLedger.toolUseIdOf(tool.id) !== undefined) {
						return
					}
					const admitted = observedLedger.recordStart({
						rawId: tool.id,
						name: tool.name,
						input: tool.input,
					})
					if (admitted.allowed) {
						observedLedger.recordResult({
							rawId: tool.id,
							text: tool.output,
							isError: tool.isError,
						})
					}
				}
				signal.throwIfAborted()
				let completion: NativeStepReceipt | undefined
				const receipt =
					recordReceipt === undefined
						? undefined
						: {
								token: crypto.randomUUID(),
								record: async (result: NativeStepResult) => {
									const outcome = outcomeOf(result, lease)
									await recordReceipt(outcome)
									completion = outcome
								},
							}
				const leaseToolContent = toolContent(turn, prompt.tool_results)
				const executeTool =
					inlineTool === undefined || !g2Enabled
						? undefined
						: async (
								call: NativeInlineToolRequest,
								callSignal: AbortSignal,
							): Promise<NativeInlineToolResponse> => {
								const outcome = await inlineTool(
									{ type: "tool_call", id: call.id, name: call.name, arguments: call.arguments },
									callSignal,
								)
								if (outcome.kind !== "result") {
									return outcome
								}
								const projected = toolContent(turn, [outcome.wire]).get(outcome.wire.id)
								if (projected !== undefined) {
									leaseToolContent.set(outcome.wire.id, projected)
								}
								const content: ReadonlyArray<NativeInlineToolContentPart> | undefined =
									projected?.content.map((part) =>
										part.type === "image"
											? { type: "image" as const, data: part.data, mimeType: part.mimeType }
											: { type: "text" as const, text: part.text },
									)
								return {
									kind: "result",
									text: outcome.wire.text,
									isError: outcome.wire.is_error,
									...(outcome.wire.truncated === true ? { truncated: true as const } : {}),
									...(content === undefined || content.length === 0 ? {} : { content }),
								}
							}
				const lease: NativeLease = options.relay.open({
					step: { ...common, ...engine },
					storedSession: "nativeSession" in engine ? engine.nativeSession : undefined,
					binding: options.binding,
					pricing,
					outputTokenLimit: options.outputTokenLimit,
					toolContent: leaseToolContent,
					...(images === undefined ? {} : { inputImageCount: images.length }),
					signal,
					...(receipt === undefined ? {} : { receipt }),
					...(executeTool === undefined ? {} : { executeTool }),
					...(onInlineContinuationDispatch === undefined ? {} : { onInlineContinuationDispatch }),
					...(observedLedger === undefined ? {} : { recordObservedTool }),
					startPreview: () => options.startPreview?.(turn.operationId),
					observed: (count) =>
						storage.kv.put(
							usageKey(turn.operationId, segment),
							addModelUsage(usage(turn.operationId, segment), count),
						),
				})
				try {
					const step: NativeStepDispatch = {
						...common,
						...engine,
						...(images === undefined ||
						(engine.harness === "claude-code" && common.results.length > 0)
							? {}
							: { images }),
						relayToken: lease.token,
						...(receipt === undefined ? {} : { [nativeStepReceiptToken]: receipt.token }),
					}
					const response = await options.send(step, signal).catch((error: unknown) => {
						if (error instanceof NativeStepImagesUnsupported) throw error
						return undefined
					})
					signal.throwIfAborted()
					if (codexG2Enabled && response?.codexThreadId !== undefined) {
						storage.kv.put(PERSISTENT_CODEX_THREAD_KEY, response.codexThreadId)
						await storage.sync()
					}
					if (grokG2Enabled && response?.grokSessionId !== undefined) {
						storage.kv.put(PERSISTENT_GROK_SESSION_KEY, response.grokSessionId)
						await storage.sync()
					}
					if (antigravityG2Enabled && response?.antigravityConversationId !== undefined) {
						storage.kv.put(PERSISTENT_ANTIGRAVITY_SESSION_KEY, response.antigravityConversationId)
						await storage.sync()
					}
					if (observedLedger !== undefined && response?.observedTools !== undefined) {
						for (const tool of response.observedTools) {
							recordObservedTool(tool)
						}
					}
					return response === undefined && completion !== undefined
						? completion
						: outcomeOf(response, lease)
				} catch (error) {
					if (error instanceof NativeStepImagesUnsupported && !signal.aborted) {
						return failedHarnessTurn(
							"native_harness_feature_unavailable",
							"The harness container needs to be updated to accept images.",
						)
					}
					return signal.aborted
						? interruptedTurn
						: failedHarnessTurn(
								"native_harness_unavailable",
								"The native harness could not complete the step.",
							)
				} finally {
					lease.close()
				}
			},
		},
	)
	return {
		...driver,
		usageIsSegmentTotal: true,
		settle: async (turn, signal, segment = 1) => {
			const result = await driver.settle(turn, signal, segment)
			if (result === null) {
				return null
			}
			const model_usage = usage(turn.operationId, segment)
			const observedEvents = g2Enabled
				? observedByOperation.get(turn.operationId)?.flush({
						crashed: result.ok === false && result.error._tag === "TurnInterrupted",
					})
				: undefined
			if (result.ok !== "paused") {
				observedByOperation.delete(turn.operationId)
			}
			const withObserved =
				observedEvents === undefined || observedEvents.length === 0
					? {}
					: { tool_events: [...observedEvents] }
			if (result.ok === "paused") {
				return { ...result, model_usage, ...withObserved }
			}
			closeTranscript(turn.operationId, !result.ok)
			return result.ok
				? { ...result, reply: { ...result.reply, ...model_usage }, ...withObserved }
				: { ...result, error: { ...result.error, model_usage }, ...withObserved }
		},
		abort: async (operation) => {
			const closed = await driver.abort(operation)
			closeTranscript(operation, true)
			return closed
		},
	}
}
