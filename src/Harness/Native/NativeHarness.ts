import { truncateText } from "../../Protocol/TextBounds.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "../../Protocol/Limits.ts"
import type { WorkerObjectState } from "../../Protocol/Cloudflare.ts"
import { nativeStepReceiptToken, NativeStepImagesUnsupported } from "../../Protocol/Native.ts"
import type { NativeStepDispatch, NativeStepRequest, NativeStepResult } from "../../Protocol/Native.ts"
import { addModelUsage } from "@checkfu/sdk/Schemas"
import type { ModelUsage } from "@checkfu/sdk/Schemas"
import { hasImages } from "../ImageInput.ts"
import type { HarnessTurnRequest } from "../TurnContract.ts"
import type { StartRuntimePreview } from "../TurnPreviews.ts"
import { openSteppedHarness } from "../SteppedHarness.ts"
import type { NativeStepReceipt, StepToolResult, SteppedHarnessContext } from "../SteppedHarness.ts"
import {
	boundedToolImages,
	interleaveToolImages,
	MAX_HARNESS_TOOL_IMAGE_CHARS,
	modelToolContent,
	modelToolText,
} from "../HarnessTools.ts"
import type { WorkspaceToolResult } from "../../Workspace/Tools.ts"
import type { HarnessToolHost } from "../HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn } from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import type { makeHarnessToolActions } from "../ToolActions.ts"
import type { ModelPricingSnapshot } from "../../Protocol/Pricing.ts"
import type { NativeModelBinding } from "./NativeModel.ts"
import type { NativeChatBinding } from "./NativeChat.ts"
import type { makeNativeRelay } from "./NativeRelay.ts"

type RawObject = WorkerObjectState
type NativeLease = ReturnType<ReturnType<typeof makeNativeRelay>["open"]>
const sessionKey = (operation: string) => `native-session:${operation}`
const usageKey = (operation: string, segment: number) => `native-usage:${operation}:${segment}`
const zeroUsage = { input_tokens: 0, output_tokens: 0 }

const outcomeOf = (response: NativeStepResult | undefined, lease: NativeLease): NativeStepReceipt => {
	if (lease.credentialRejected()) {
		return failedHarnessTurn(
			"model_credential_rejected",
			"The model provider rejected the credential. Choose an active credential on the Agent and start a new Session, or update the deployment’s provider key.",
		)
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
	if (response.type === "reply") {
		const text = truncateText(response.text, MAX_MESSAGE_TEXT_LENGTH)
		const startedAt = lease.previewOrigin(response.text)
		return {
			ok: true,
			reply: {
				...(startedAt === undefined ? {} : { response_started_at: startedAt }),
				thinking: null,
				text,
				...(ending?.type === "output_limit" || text !== response.text
					? { truncated: true as const }
					: {}),
				...zeroUsage,
				stop_reason: { type: "end_turn" },
			},
		}
	}
	return response
}

export const openNativeHarness = (options: {
	readonly harness: NativeStepRequest["harness"]
	readonly binding: NativeModelBinding | NativeChatBinding
	readonly pricing: ModelPricingSnapshot
	readonly send: (step: NativeStepDispatch, signal: AbortSignal) => Promise<NativeStepResult>
	readonly ctx: RawObject
	readonly first: HarnessTurnRequest
	readonly tools: HarnessToolHost
	readonly startPreview?: StartRuntimePreview
	readonly relay: ReturnType<typeof makeNativeRelay>
	readonly history: SteppedHarnessContext["history"]
	readonly toolLimitReached?: SteppedHarnessContext["toolLimitReached"]
	readonly restoreWorkspace: ReturnType<typeof makeHarnessToolActions>["restoreWorkspace"]
	readonly toolResultContent?: ReturnType<typeof makeHarnessToolActions>["resultContent"]
}): HarnessTurnDriver => {
	const { storage } = options.ctx
	const retainedSession = (operation: string) => storage.kv.get<string>(sessionKey(operation))
	const usage = (operation: string, segment: number): ModelUsage =>
		storage.kv.get<ModelUsage>(usageKey(operation, segment)) ?? zeroUsage
	const { pricing } = options
	const toolContent = (turn: HarnessTurnRequest, results: ReadonlyArray<StepToolResult>) => {
		const read = options.toolResultContent
		const content = new Map<string, WorkspaceToolResult>()
		if (read === undefined) {
			return content
		}
		let room = MAX_HARNESS_TOOL_IMAGE_CHARS
		for (const result of results.toReversed()) {
			const parts = read(turn, result.id)
			const next = boundedToolImages(parts, room)
			if (next.retained.length === 0) {
				continue
			}
			const ordered = interleaveToolImages(parts, next.retained)
			const output = { content: ordered, isError: result.is_error }
			content.set(result.id, { ...output, content: modelToolContent(output, result.truncated) })
			room = next.room
		}
		return content
	}
	const closeTranscript = (operation: string) => {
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
			...(options.toolLimitReached === undefined ? {} : { toolLimitReached: options.toolLimitReached }),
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
			exchange: async (prompt, turn, signal, segment, recordReceipt) => {
				await options.relay.recoverUsage()
				signal.throwIfAborted()
				const effort = turn.effort
				const images = hasImages(turn.images) ? turn.images : undefined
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
					tools: prompt.tools,
					results: prompt.tool_results.map(({ id, name, arguments: args, text, is_error }) => ({
						id,
						name,
						arguments: args,
						text,
						isError: is_error,
					})),
				}
				const engine =
					options.harness === "claude-code"
						? {
								harness: options.harness,
								nativeSession: retainedSession(turn.operationId) ?? crypto.randomUUID(),
							}
						: { harness: options.harness }
				if (engine.nativeSession !== undefined) {
					storage.kv.put(sessionKey(turn.operationId), engine.nativeSession)
					await storage.sync()
				}
				signal.throwIfAborted()
				let completion: NativeStepReceipt | undefined
				const receipt = recordReceipt === undefined ? undefined : {
					token: crypto.randomUUID(),
					record: async (result: NativeStepResult) => {
						const outcome = outcomeOf(result, lease)
						await recordReceipt(outcome)
						completion = outcome
					},
				}
				const lease: NativeLease = options.relay.open({
					step: { ...common, ...engine },
					storedSession: engine.nativeSession,
					binding: options.binding,
					pricing,
					toolContent: toolContent(turn, prompt.tool_results),
					...(images === undefined ? {} : { inputImageCount: images.length }),
					signal,
					...(receipt === undefined ? {} : { receipt }),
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
						...(images === undefined || (engine.harness === "claude-code" && common.results.length > 0)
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
			if (result.ok === "paused") {
				return { ...result, model_usage }
			}
			closeTranscript(turn.operationId)
			return result.ok
				? { ...result, reply: { ...result.reply, ...model_usage } }
				: { ...result, error: { ...result.error, model_usage } }
		},
		abort: async (operation) => {
			const closed = await driver.abort(operation)
			closeTranscript(operation)
			return closed
		},
	}
}
