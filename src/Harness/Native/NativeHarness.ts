import { truncateText } from "../../Protocol/TextBounds.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "../../Protocol/Limits.ts"
import type { WorkerObjectState } from "../../Protocol/Cloudflare.ts"
import { nativeStepId, nativeStepReceiptToken } from "../../Protocol/Native.ts"
import type {
	NativeInlineToolContentPart,
	NativeInlineToolRequest,
	NativeInlineToolResponse,
	NativeObservedTool,
	NativeStepDispatch,
	NativeStepImagesUnsupported,
	NativeStepRequest,
	NativeStepResult,
} from "../../Protocol/Native.ts"
import { addModelUsage } from "../../Protocol/ProtocolSchemas.ts"
import type { ModelUsage } from "../../Protocol/ProtocolSchemas.ts"
import { hasImages } from "../ImageInput.ts"
import type { HarnessTurnRequest } from "../TurnContract.ts"
import type { StartRuntimePreview } from "../TurnPreviews.ts"
import { openSteppedHarness } from "../SteppedHarness.ts"
import type {
	InlineStepToolExecutor,
	NativeStepReceiptOutcome,
	StepOutcome,
	StepRequest,
	StepToolResult,
	SteppedHarnessContext,
} from "../SteppedHarness.ts"
import { modelToolContent, modelToolText } from "../HarnessTools.ts"
import type { WorkspaceToolResult } from "../../Workspace/Tools.ts"
import type { HarnessToolHost } from "../HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn, rejectedModelCredential } from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import type { makeHarnessToolActions } from "../ToolActions.ts"
import type { ModelPricingSnapshot } from "../../Protocol/Pricing.ts"
import type { NativeModelBinding } from "./NativeModel.ts"
import type { NativeChatBinding } from "./NativeChat.ts"
import type { NativeActiveLease, NativeLeaseState, makeNativeRelay } from "./NativeRelay.ts"
import { BUILTIN_TOOL_NAMES, builtinPermission } from "../../Protocol/BuiltinTools.ts"
import {
	NATIVE_HARNESS_SPECS,
	buildNativeEngine,
	resetPersistentNativeSessions,
} from "./NativeSpecs.ts"
import { openObservedTools } from "./ObservedTools.ts"
import { rememberNativeToolHistory, resolveNativeToolHistory } from "./NativeToolHistory.ts"

const isImagesUnsupported = (error: unknown): error is NativeStepImagesUnsupported =>
	error instanceof Error && error.name === "NativeStepImagesUnsupported"

const NATIVE_OBSERVED_TOOL_LIMIT = 1000

type RawObject = WorkerObjectState
type NativeLease = ReturnType<ReturnType<typeof makeNativeRelay>["open"]>
const sessionKey = (operation: string) => `native-session:${operation}`
const usageKey = (operation: string, segment: number) => `native-usage:${operation}:${segment}`
const zeroUsage = { input_tokens: 0, output_tokens: 0 }

const outcomeOf = (
	response: NativeStepResult | undefined,
	lease: NativeLease,
): NativeStepReceiptOutcome => {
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
	readonly reattach?: (
		stepId: string,
		step: NativeStepDispatch,
		signal: AbortSignal,
	) => Promise<NativeStepResult | "missing">
	readonly abortStep?: (stepId?: string) => Promise<void>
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
	const spec = NATIVE_HARNESS_SPECS[options.harness]
	const g2Enabled =
		options.first.repliesOnly !== true &&
		(options.g2Native?.enabled ?? options.nativeWorkspaceDir !== undefined)
	const workspaceDir = options.nativeWorkspaceDir ?? options.g2Native?.workspaceDir ?? "/workspace"
	const observed = openObservedTools(storage, { limit: NATIVE_OBSERVED_TOOL_LIMIT })
	const mutatedOperations = new Set<string>()
	const lastStepIds = new Map<string, string>()
	const persistentSession = () => storage.kv.get<string>(spec.persistentSessionKey)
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
			if (projected === undefined) {
				continue
			}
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
	const clearRetainedSession = (operation: string) => {
		const session = retainedSession(operation)
		if (session !== undefined) {
			if (spec.clearsRelayTranscript) {
				options.relay.clear(session)
			}
			storage.kv.delete(sessionKey(operation))
		}
	}
	const promoteRetainedSession = async (operation: string) => {
		if (!g2Enabled || !spec.clearsRelayTranscript) {
			return
		}
		const session = retainedSession(operation)
		if (session === undefined) {
			return
		}
		storage.kv.put(spec.persistentSessionKey, session)
		storage.kv.delete(sessionKey(operation))
		await storage.sync()
	}
	const closeTranscript = (operation: string, resetPersistent = false) => {
		mutatedOperations.delete(operation)
		clearRetainedSession(operation)
		if (g2Enabled && resetPersistent) {
			resetPersistentNativeSessions(storage.kv, options.relay.clear)
		}
	}
	const executeNativeStep = async (
		prompt: StepRequest,
		turn: HarnessTurnRequest,
		signal: AbortSignal,
		segment: number,
		recordReceipt: ((outcome: NativeStepReceiptOutcome) => Promise<void>) | undefined,
		inlineTool: InlineStepToolExecutor | undefined,
		onInlineContinuationDispatch: ((toolResultIds: ReadonlyArray<string>) => void) | undefined,
		mode:
			| { readonly kind: "exchange"; readonly stepId: string | undefined }
			| {
					readonly kind: "reattach"
					readonly stepId: string
					readonly savedLease: NativeActiveLease
					readonly run: (
						stepId: string,
						step: NativeStepDispatch,
						signal: AbortSignal,
					) => Promise<NativeStepResult | "missing">
			  },
	): Promise<StepOutcome | "missing"> => {
		await options.relay.recoverUsage()
		signal.throwIfAborted()
		if (
			mode.kind === "exchange" &&
			g2Enabled &&
			turn.unpublishedOperationIds.length > 0 &&
			prompt.tool_results.length === 0
		) {
			resetPersistentNativeSessions(storage.kv, options.relay.clear)
			await storage.sync()
		}
		const effort = turn.effort
		const images = hasImages(turn.images) ? turn.images : undefined
		const disabledBuiltins = g2Enabled
			? BUILTIN_TOOL_NAMES.filter(
					(name) =>
						spec.nativeWorkspaceTools.has(name) &&
						builtinPermission(turn.builtins, name) !== "allow",
				)
			: []
		const readOnlySet = new Set(prompt.readOnlyTools ?? [])
		const filteredTools = g2Enabled
			? prompt.tools.filter(
					(tool) =>
						!spec.nativeWorkspaceTools.has(tool.name) ||
						builtinPermission(turn.builtins, tool.name) === "ask",
				)
			: prompt.tools
		const offeredTools = filteredTools.map((tool) => ({
			...tool,
			...(readOnlySet.has(tool.name) ? { readOnlyHint: true } : {}),
		}))
		if (prompt.tool_results.length > 0) {
			mutatedOperations.add(turn.operationId)
		}
		const toolHistory = resolveNativeToolHistory(storage.kv, prompt.history, turn)
		const common = {
			turn: turn.turn,
			...(effort === undefined ? {} : { effort }),
			model: options.binding.format === "chat-completions" ? options.binding.model : prompt.model,
			instructions: [prompt.system, prompt.system_context].filter(Boolean).join("\n\n"),
			input: prompt.input,
			history: prompt.history.flatMap(({ user, assistant }) => [
				{ role: "user" as const, text: user },
				{ role: "assistant" as const, text: assistant },
			]),
			...(toolHistory === undefined ? {} : { toolHistory }),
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
		const existingPersistentSession = g2Enabled ? persistentSession() : undefined
		const allowWebSearch = turn.allowWebSearch ?? options.g2Native?.allowWebSearch === true
		const engine = buildNativeEngine(options.harness, {
			g2Enabled,
			workspaceDir,
			allowWebSearch,
			existingPersistentSession,
			retainedSession: () => retainedSession(turn.operationId),
		})
		if (
			mode.kind === "exchange" &&
			"nativeSession" in engine &&
			engine.nativeSession !== undefined &&
			(!g2Enabled || existingPersistentSession === undefined)
		) {
			storage.kv.put(sessionKey(turn.operationId), engine.nativeSession)
			await storage.sync()
		}
		if (g2Enabled) {
			observed.ensure(turn.operationId, turn.turn)
		}
		const recordObservedTool = (tool: NativeObservedTool) => {
			if (!g2Enabled) {
				return
			}
			observed.record(turn.operationId, turn.turn, {
				rawId: tool.id,
				name: tool.name,
				input: tool.input,
				output: tool.output,
				isError: tool.isError,
			})
		}
		signal.throwIfAborted()
		let completion: NativeStepReceiptOutcome | undefined
		const relayToken = mode.kind === "reattach" ? mode.savedLease.relayToken : crypto.randomUUID()
		const receiptToken =
			recordReceipt === undefined
				? undefined
				: mode.kind === "reattach"
					? mode.savedLease.receiptToken
					: crypto.randomUUID()
		const receipt =
			recordReceipt === undefined || receiptToken === undefined
				? undefined
				: {
						token: receiptToken,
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
						mutatedOperations.add(turn.operationId)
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
		const stepId = mode.stepId
		if (stepId !== undefined) {
			lastStepIds.set(turn.operationId, stepId)
		}
		if (mode.kind === "exchange" && stepId !== undefined) {
			options.relay.writeLease({
				stepId,
				operationId: turn.operationId,
				segment,
				turn: turn.turn,
				relayToken,
				...(receiptToken === undefined ? {} : { receiptToken }),
			})
			await storage.sync()
			if (signal.aborted) {
				options.relay.deleteLease(turn.operationId, stepId)
				signal.throwIfAborted()
			}
		}
		const initialState: NativeLeaseState | undefined =
			mode.kind === "reattach"
				? {
						...(mode.savedLease.ending === undefined ? {} : { ending: mode.savedLease.ending }),
						...(mode.savedLease.thinking === undefined
							? {}
							: { thinking: mode.savedLease.thinking }),
						...(mode.savedLease.credentialRejected === true ? { credentialRejected: true } : {}),
						...(mode.savedLease.imagesRejected === true ? { imagesRejected: true } : {}),
						...(mode.savedLease.modelRequestInFlight === true
							? { modelRequestInFlight: true }
							: {}),
						...(mode.savedLease.dispatchedModelDigests === undefined
							? {}
							: { dispatchedModelDigests: mode.savedLease.dispatchedModelDigests }),
					}
				: undefined
		const lease: NativeLease = options.relay.open({
			token: relayToken,
			...(initialState === undefined ? {} : { initialState }),
			...(stepId === undefined
				? {}
				: {
						onStateChange: async (state) => {
							options.relay.updateLeaseState(turn.operationId, stepId, state)
							await storage.sync()
						},
					}),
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
			...(g2Enabled ? { recordObservedTool } : {}),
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
				...(images === undefined ? {} : { images }),
				relayToken: lease.token,
				...(receipt === undefined ? {} : { [nativeStepReceiptToken]: receipt.token }),
				...(stepId === undefined ? {} : { [nativeStepId]: stepId }),
			}
			const rawResponse =
				mode.kind === "reattach"
					? await mode.run(mode.stepId, step, signal).catch((error: unknown) => {
							if (isImagesUnsupported(error)) {
								throw error
							}
							return undefined
						})
					: await options.send(step, signal).catch((error: unknown) => {
							if (isImagesUnsupported(error)) {
								throw error
							}
							return undefined
						})
			signal.throwIfAborted()
			if (rawResponse === "missing") {
				return completion ?? "missing"
			}
			const response = rawResponse
			const responseSessionId =
				g2Enabled &&
				response !== undefined &&
				!lease.credentialRejected() &&
				!lease.imagesRejected()
					? spec.readResponseSessionId(response)
					: undefined
			if (responseSessionId !== undefined) {
				storage.kv.put(spec.persistentSessionKey, responseSessionId)
				await storage.sync()
			}
			if (g2Enabled && response?.observedTools !== undefined) {
				for (const tool of response.observedTools) {
					recordObservedTool(tool)
				}
			}
			const isBatchedPause =
				response?.type === "tool_calls" ||
				(response === undefined &&
					completion !== undefined &&
					"type" in completion &&
					completion.type === "tool_calls")
			if (options.harness === "claude-code" && isBatchedPause) {
				// Claude Code's single deferred_tool_use cannot resume 2+ paused calls cleanly.
				// Rotate the Claude transcript so Step 2 resumes cleanly via fallbackPrompt +
				// grouped anthropicMessagesWithRecoveredResults without leaving orphaned
				// hook_deferred_tool attachments in native_transcript for future turns.
				closeTranscript(turn.operationId, true)
				await storage.sync()
			}
			return response === undefined && completion !== undefined
				? completion
				: outcomeOf(response, lease)
		} catch (error) {
			if (isImagesUnsupported(error) && !signal.aborted) {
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
			if (lease.transcriptAppended()) {
				mutatedOperations.add(turn.operationId)
			}
			lease.close()
			if (stepId !== undefined) {
				if (!signal.aborted && lastStepIds.get(turn.operationId) === stepId) {
					lastStepIds.delete(turn.operationId)
				}
				options.relay.deleteLease(turn.operationId, stepId)
			}
		}
	}
	const reattachOption = options.reattach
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
			onTurnCompleted: (turn, step, replyText) => {
				if (turn.repliesOnly === true || step.tool_results.length === 0) {
					return
				}
				rememberNativeToolHistory(storage.kv, {
					turn: turn.turn,
					operationId: turn.operationId,
					user: step.input,
					assistant: replyText,
					results: step.tool_results.map(({ id, name, arguments: args, text, is_error }) => ({
						id,
						name,
						arguments: args,
						text,
						isError: is_error,
					})),
				})
			},
			exchange: async (
				prompt,
				turn,
				signal,
				segment,
				recordReceipt,
				_protocol,
				inlineTool,
				onInlineContinuationDispatch,
				stepId,
			) => {
				const outcome = await executeNativeStep(
					prompt,
					turn,
					signal,
					segment,
					recordReceipt,
					inlineTool,
					onInlineContinuationDispatch,
					{ kind: "exchange", stepId },
				)
				if (outcome === "missing") {
					return interruptedTurn
				}
				return outcome
			},
			...(reattachOption === undefined
				? {}
				: {
						reattach: async (
							stepId,
							prompt,
							turn,
							signal,
							segment,
							recordReceipt,
							inlineTool,
							onInlineContinuationDispatch,
						) => {
							const savedLease = options.relay.readLease(turn.operationId)
							if (savedLease === undefined || savedLease.stepId !== stepId) {
								options.relay.deleteLease(turn.operationId)
								return "missing"
							}
							return executeNativeStep(
								prompt,
								turn,
								signal,
								segment,
								recordReceipt,
								inlineTool,
								onInlineContinuationDispatch,
								{ kind: "reattach", stepId, savedLease, run: reattachOption },
							)
						},
					}),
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
			const hadObservedTools = g2Enabled && observed.hasRecorded(turn.operationId)
			const withObserved = g2Enabled
				? observed.flushField(turn.operationId, {
						crashed: result.ok === false && result.error._tag === "TurnInterrupted",
						keep: result.ok === "paused",
					})
				: {}
			if (result.ok === "paused") {
				return { ...result, model_usage, ...withObserved }
			}
			options.relay.deleteLease(turn.operationId)
			if (result.ok) {
				if (g2Enabled) {
					await promoteRetainedSession(turn.operationId)
					mutatedOperations.delete(turn.operationId)
				} else {
					closeTranscript(turn.operationId, false)
				}
				return { ...result, reply: { ...result.reply, ...model_usage }, ...withObserved }
			}
			const shouldResetPersistent =
				result.error._tag === "TurnInterrupted" ||
				hadObservedTools ||
				mutatedOperations.has(turn.operationId) ||
				result.error.error_type === "tool_limit" ||
				result.error.error_type === "native_harness_action_changed"
			closeTranscript(turn.operationId, shouldResetPersistent)
			return { ...result, error: { ...result.error, model_usage }, ...withObserved }
		},
		abort: async (operation) => {
			const stepId = lastStepIds.get(operation) ?? options.relay.readRawLease(operation)?.stepId
			lastStepIds.delete(operation)
			options.relay.deleteLease(operation)
			const closed = await driver.abort(operation)
			if (options.abortStep !== undefined && stepId !== undefined) {
				await options.abortStep(stepId).catch(() => undefined)
			}
			if (g2Enabled) {
				observed.clear(operation)
			}
			closeTranscript(operation, true)
			return closed
		},
	}
}
