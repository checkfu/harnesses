import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import * as Schema from "effect/Schema"
import { toolUseOf } from "../Protocol/ToolEventBounds.ts"
import { isAgentHarness } from "../Protocol/HarnessIds.ts"
import { ModelUsage, PositiveInt, addModelUsage } from "../Protocol/ProtocolSchemas.ts"
import {
	HarnessAnswerRefused,
	HarnessPausedTurn,
	HarnessSettledTurn,
	HarnessTurnRequest,
	mcpServerErrorKey,
	turnOperationId,
} from "./TurnContract.ts"
import type { HarnessActionAnswer, HarnessTurnOutcome, McpServerError } from "./TurnContract.ts"
import type { makeTurnPreviews } from "./TurnPreviews.ts"
import type { makeHarnessToolActions } from "./ToolActions.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import { boundedToolImages, harnessToolImages } from "./HarnessTools.ts"
import type { SqliteTurnFence } from "../Pi/TurnFence.ts"
import { readHarnessRecord } from "./StoredHarnessRecord.ts"
import { failedHarnessTurn, interruptedTurn, unavailableModelCredential } from "./HarnessTurn.ts"
import type {
	AlternateHarness,
	HarnessDriverOutcome,
	HarnessSubmissionFailure,
	HarnessTurnDriver,
} from "./HarnessTurn.ts"
import { hasImages, imageInputLimit } from "./ImageInput.ts"
import { hasModelUsage } from "./SubagentRunner.ts"

const HARNESS = "checkfu-session-harness"
const MODEL_BINDING = "harness-model-binding"
const LAST_OPERATION = "harness-last-operation"
const requestKey = (id: string) => `harness-operation:${id}`
const outcomeKey = (id: string) => `harness-outcome:${id}`
const pauseKey = (id: string) => `harness-paused:${id}`
const eventKey = (id: string) => `harness-reported-tools:${id}`
const mcpErrorKey = (id: string) => `harness-reported-mcp-errors:${id}`
const legacyUsageKey = (id: string, pause: string) => `harness-pause-usage:${id}:${pause}`
const usageKey = (id: string, segment: number) => `harness-span-usage:${id}:${segment}`
const IMAGES_UNSUPPORTED = {
	error_type: "image_input_unsupported",
	message: "Choose a harness and model that support images, or send text only.",
}
export type ToolResultImageSupport =
	| { readonly maxImages: number }
	| { readonly maxImageChars: number }
const toolAnswerImageLimit = (
	answer: Extract<typeof HarnessActionAnswer.Type, { type: "result" }>,
	support: ToolResultImageSupport,
) => {
	const input = { text: answer.text, images: answer.images }
	if ("maxImages" in support) {
		if ((answer.images?.length ?? 0) > support.maxImages) {
			return {
				error_type: "images_too_large",
				message: `The model can read at most ${support.maxImages} images in a tool result.`,
			}
		}
		return imageInputLimit(input)
	}
	const images = harnessToolImages(answer.images)
	const { retained } = boundedToolImages(images, support.maxImageChars)
	return retained.length === images.length
		? imageInputLimit(input)
		: {
				error_type: "images_too_large",
				message:
					"The images exceed the available tool result image budget. Send fewer or smaller images.",
			}
}
const zeroUsage: ModelUsage = { input_tokens: 0, output_tokens: 0 }
type Paused = Extract<HarnessTurnOutcome, { readonly ok: "paused" }>
export const HarnessPauseRow = Schema.Struct({
	outcome: HarnessPausedTurn,
	usage: ModelUsage,
	charged: Schema.Boolean,
	sealedSegment: Schema.optionalKey(PositiveInt),
})
type Pause = typeof HarnessPauseRow.Type
const readPause = readHarnessRecord(HarnessPauseRow)
const readOutcome = readHarnessRecord(HarnessSettledTurn)
const readUsage = readHarnessRecord(ModelUsage)
export const ReportedTools = Schema.Array(Schema.String)
const readReported = readHarnessRecord(ReportedTools)
export const ReportedMcpErrors = Schema.Array(Schema.String)
const readReportedMcpErrors = readHarnessRecord(ReportedMcpErrors)
export const ModelBinding = Schema.Struct({
	provider: HarnessTurnRequest.fields.provider,
	modelId: HarnessTurnRequest.fields.modelId,
	modelCredentialId: HarnessTurnRequest.fields.modelCredentialId,
})
type ModelBinding = typeof ModelBinding.Type
const readModelBinding = readHarnessRecord(ModelBinding)

const modelBindingOf = ({ provider, modelId, modelCredentialId }: ModelBinding): ModelBinding => ({
	provider,
	modelId,
	...(modelCredentialId === undefined ? {} : { modelCredentialId }),
})

const sameModelBinding = (left: ModelBinding, right: ModelBinding): boolean =>
	left.provider === right.provider &&
	left.modelId === right.modelId &&
	left.modelCredentialId === right.modelCredentialId

type AlternateTurnRequest = HarnessTurnRequest & { readonly harness: AlternateHarness }
type DurableStorage = WorkerObjectState["storage"]
type TurnStorage = Pick<DurableStorage, "transactionSync"> & {
	readonly kv: Pick<DurableStorage["kv"], "get" | "put">
}
interface RuntimeControls {
	readonly supportsImageInput: (request: AlternateTurnRequest) => boolean
	readonly toolResultImageSupport?: (
		request: AlternateTurnRequest,
	) => ToolResultImageSupport | undefined
	readonly checkModelCredential?: (
		request: AlternateTurnRequest,
		signal: AbortSignal,
	) => Promise<boolean>
	readonly graceMs: number
	readonly markNativeCancelled: (request: AlternateTurnRequest) => void
	readonly reset: () => Promise<void>
	readonly keepAlive: (work: Promise<unknown>) => void
	readonly mcpErrors: (turn: number) => ReadonlyArray<McpServerError>
	readonly projectLegacyDiscovery?: HarnessToolHost["projectLegacyDiscovery"]
	readonly declaredBytes?: (turn: number) => number | undefined
	readonly subagentUsage?: {
		readonly read: (operationId: string) => ModelUsage | undefined
		readonly clear: (operationId: string) => void
	}
	readonly cleanupOperation?: (operationId: string) => void
}

type TurnCancellation = {
	readonly controller: AbortController
	submission?: Promise<void | HarnessSubmissionFailure>
}
const isTurnRequest = Schema.is(HarnessTurnRequest)
const validTurn = (turn: number) => Number.isSafeInteger(turn) && turn > 0
const mismatch = () =>
	failedHarnessTurn("harness_mismatch", "The session is bound to a different harness.", true)

export const makeAlternateTurns = (
	storage: TurnStorage,
	fence: Pick<SqliteTurnFence, "isCancelled" | "markCancelled">,
	enterWorkspace: (turn: number) => Promise<boolean>,
	open: (request: AlternateTurnRequest) => Promise<HarnessTurnDriver>,
	actions: Pick<
		ReturnType<typeof makeHarnessToolActions>,
		"ready" | "events" | "answerCall" | "awaitsResult" | "confirmLegacyEvents"
	>,
	runtime: RuntimeControls,
	previews?: Pick<ReturnType<typeof makeTurnPreviews>, "start">,
) => {
	const active = new Map<
		string,
		{ readonly outcome: Promise<HarnessTurnOutcome>; readonly cancellation: TurnCancellation }
	>()
	const aborting = new Map<string, Promise<boolean>>()
	let driver: Promise<HarnessTurnDriver> | undefined
	const getDriver = (request: AlternateTurnRequest) => {
		driver ??= open(request).catch((error: unknown) => {
			driver = undefined
			throw error
		})
		return driver
	}
	const harness = () => storage.kv.get<unknown>(HARNESS)
	const admits = (value: HarnessTurnRequest): value is AlternateTurnRequest => {
		const { harness: requested } = value
		if (
			!validTurn(value.turn) ||
			requested === undefined ||
			requested === "pi" ||
			!isAgentHarness(requested)
		) {
			return false
		}
		const selected = harness()
		return selected === undefined || selected === value.harness
	}
	const receipt = (id: string) => readOutcome(storage.kv, outcomeKey(id))
	const storedRequest = (id: string) => storage.kv.get<unknown>(requestKey(id))
	const request = (id: string) => {
		const pending = storedRequest(id)
		return isTurnRequest(pending) &&
			admits(pending) &&
			pending.operationId === id &&
			turnOperationId(pending.turn) === id
			? pending
			: undefined
	}
	const lastRequest = () => {
		const id = storage.kv.get<unknown>(LAST_OPERATION)
		return typeof id === "string" ? request(id) : undefined
	}
	const history = (input: HarnessTurnRequest) => {
		if (input.published !== undefined) {
			return input.published
		}
		const exchanges: Array<{ user: string; assistant: string }> = []
		const unpublished = new Set(input.unpublishedOperationIds)
		for (let turn = input.turn - 1; turn >= Math.max(1, input.turn - 16); turn--) {
			const id = turnOperationId(turn)
			const prior = request(id)
			if (prior === undefined) {
				continue
			}
			const outcome = receipt(id)
			if (
				!unpublished.has(id) &&
				outcome?.ok === true &&
				outcome.reply.stop_reason.type !== "refusal" &&
				!fence.isCancelled(id)
			) {
				exchanges.push({ user: prior.text, assistant: outcome.reply.text })
			}
			for (const omitted of prior.unpublishedOperationIds) {
				unpublished.add(omitted)
			}
		}
		return exchanges.reverse()
	}
	const storedPause = (id: string) => readPause(storage.kv, pauseKey(id))
	const pendingToolResultImages = (id: string): ToolResultImageSupport | null => {
		const call = toolUseOf(id)
		if (call === undefined || !actions.awaitsResult(id)) {
			return null
		}
		const operation = turnOperationId(call.turn)
		const pause = storedPause(operation)
		if (
			receipt(operation) !== undefined ||
			!pause?.outcome.calls.some((entry) => entry.tool_use_id === id && entry.awaits === "result")
		) {
			return null
		}
		const admitted = request(operation)
		return admitted === undefined ? null : (runtime.toolResultImageSupport?.(admitted) ?? null)
	}
	const reported = (id: string) => new Set(readReported(storage.kv, eventKey(id)) ?? [])
	const reportedMcpErrors = (id: string) =>
		new Set(readReportedMcpErrors(storage.kv, mcpErrorKey(id)) ?? [])
	const confirmEvents = (id: string, pause: Pause): Pause => {
		const { tool_events, mcp_errors, ...outcome } = pause.outcome
		if (tool_events !== undefined) {
			const known = reported(id)
			for (const event of tool_events) {
				known.add(event.tool_use_id)
			}
			storage.kv.put(eventKey(id), [...known])
		}
		if (mcp_errors !== undefined) {
			const known = reportedMcpErrors(id)
			for (const error of mcp_errors) {
				known.add(mcpServerErrorKey(error))
			}
			storage.kv.put(mcpErrorKey(id), [...known])
		}
		return tool_events === undefined && mcp_errors === undefined ? pause : { ...pause, outcome }
	}
	const answerCall = (
		id: string,
		answer: typeof HarnessActionAnswer.Type,
	): "delivered" | "gone" | HarnessAnswerRefused =>
		storage.transactionSync(() => {
			const call = toolUseOf(id)
			if (call === undefined) {
				return "gone"
			}
			const operation = turnOperationId(call.turn)
			const delivered = actions.answerCall(id, answer, () => {
				if (answer.type !== "result" || !hasImages(answer.images)) {
					return undefined
				}
				const admitted = request(operation)
				const support =
					admitted === undefined ? undefined : runtime.toolResultImageSupport?.(admitted)
				const refusal =
					support === undefined ? IMAGES_UNSUPPORTED : toolAnswerImageLimit(answer, support)
				return refusal === undefined ? undefined : new HarnessAnswerRefused(refusal)
			})
			const pause = storedPause(operation)
			if (
				delivered === "delivered" &&
				pause?.outcome.calls.some((entry) => entry.tool_use_id === id)
			) {
				storage.kv.put(pauseKey(operation), confirmEvents(operation, pause))
			}
			return delivered
		})
	const pendingPause = (id: string): Paused | undefined => {
		const entry = storedPause(id)
		if (entry === undefined) {
			return undefined
		}
		if (entry.sealedSegment !== undefined && !entry.charged) {
			const usage = readUsage(storage.kv, usageKey(id, entry.sealedSegment))
			if (usage === undefined) {
				throw new Error("The alternate harness lost a sealed usage receipt.")
			}
			// Answers can arrive during a recovery of the preceding span. Only admission
			// of the successor can let either a caller or a native alarm continue the turn.
			return { ok: "paused", calls: [], pause_usage: usage }
		}
		const { outcome } = entry
		const calls = outcome.calls.filter(({ tool_use_id }) => !actions.ready(tool_use_id))
		return calls.length === 0 ? undefined : { ...outcome, calls }
	}
	const pauseUsage = (id: string, pause: string, segment?: number): ModelUsage =>
		storage.transactionSync(() => {
			const key = segment === undefined ? legacyUsageKey(id, pause) : usageKey(id, segment)
			const saved = readUsage(storage.kv, key)
			if (saved !== undefined) {
				return saved
			}
			const entry = storedPause(id)
			if (entry === undefined) {
				return zeroUsage
			}
			const issued = new Set(entry.outcome.calls.map(({ tool_use_id }) => tool_use_id))
			if (!pause.split(",").every((call) => issued.has(call))) {
				return zeroUsage
			}
			const legacy = readUsage(storage.kv, legacyUsageKey(id, pause))
			if (entry.sealedSegment !== undefined) {
				return zeroUsage
			}
			const usage = legacy ?? (entry.charged ? zeroUsage : entry.usage)
			storage.kv.put(pauseKey(id), {
				...confirmEvents(id, entry),
				...(segment === undefined ? { charged: true } : { sealedSegment: segment }),
			})
			if (segment === undefined) {
				runtime.subagentUsage?.clear(id)
			}
			storage.kv.put(key, usage)
			return usage
		})
	const enterSegment = (id: string, segment: number) =>
		storage.transactionSync(() => {
			const saved = readUsage(storage.kv, usageKey(id, segment))
			if (saved !== undefined) {
				return saved
			}
			const paused = storedPause(id)
			if (segment > 1 && paused?.sealedSegment === segment - 1 && !paused.charged) {
				// A successor Session span is admitted only after its predecessor's pause commits.
				storage.kv.put(pauseKey(id), { ...paused, charged: true })
				runtime.subagentUsage?.clear(id)
			}
			return undefined
		})
	const finalize = (
		id: string,
		outcome: HarnessDriverOutcome,
		usageIsSegmentTotal = false,
	): HarnessTurnOutcome =>
		storage.transactionSync(() => {
			const existing = receipt(id)
			if (existing !== undefined) {
				return existing
			}
			const result = fence.isCancelled(id) ? interruptedTurn : outcome
			const pause = storedPause(id)
			const carried = !usageIsSegmentTotal && pause?.charged === false ? pause.usage : zeroUsage
			const subagentTokens = runtime.subagentUsage?.read(id) ?? zeroUsage
			if (result.ok === "paused") {
				const { model_usage, ...paused } = result
				if (!usageIsSegmentTotal) {
					runtime.subagentUsage?.clear(id)
				}
				storage.kv.put<Pause>(pauseKey(id), {
					outcome: paused,
					usage: addModelUsage(addModelUsage(model_usage ?? zeroUsage, carried), subagentTokens),
					charged: false,
				})
				return paused
			}
			const added = addModelUsage(carried, subagentTokens)
			const complete =
				result.ok === true
					? { ...result, reply: { ...result.reply, ...addModelUsage(result.reply, added) } }
					: result.error._tag === "TurnFailed" && (pause?.charged === false || hasModelUsage(added))
						? {
								...result,
								error: {
									...result.error,
									model_usage: addModelUsage(result.error.model_usage ?? zeroUsage, added),
								},
							}
						: result
			storage.kv.put(outcomeKey(id), complete)
			runtime.cleanupOperation?.(id)
			runtime.subagentUsage?.clear(id)
			return complete
		})
	const abort = (id: string): Promise<boolean> => {
		if (receipt(id) !== undefined) {
			return Promise.resolve(true)
		}
		const previous = aborting.get(id)
		if (previous !== undefined) {
			return previous
		}
		const pending = request(id)
		storage.transactionSync(() => {
			fence.markCancelled(id)
			if (pending !== undefined) {
				runtime.markNativeCancelled(pending)
			}
		})
		const cancellation = active.get(id)?.cancellation
		cancellation?.controller.abort()
		const nativeStop = (async () => {
			// A submission whose acknowledgement failed may still have been admitted.
			await cancellation?.submission?.catch(() => undefined)
			if (pending !== undefined) {
				const engine = await getDriver(pending)
				await engine.abort(id).catch(() => engine.abort(id))
			}
		})()
		const stopping = (async () => {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				const graceful = await Promise.race([
					nativeStop.then(
						() => true,
						() => false,
					),
					new Promise<boolean>((resolve) => {
						timer = setTimeout(() => resolve(false), runtime.graceMs)
					}),
				])
				finalize(id, interruptedTurn)
				if (!graceful) {
					await runtime.reset()
				}
				return true
			} finally {
				clearTimeout(timer)
				aborting.delete(id)
			}
		})()
		aborting.set(id, stopping)
		runtime.keepAlive(stopping.catch(() => undefined))
		return stopping
	}
	const cancelledOutcome = async (id: string): Promise<HarnessTurnOutcome> => {
		await abort(id)
		return interruptedTurn
	}
	const run = async (input: HarnessTurnRequest, segment?: number): Promise<HarnessTurnOutcome> => {
		if (!validTurn(input.turn)) {
			return failedHarnessTurn("invalid_turn", "A Session turn must be a positive integer.", true)
		}
		const id = input.operationId
		if (id !== turnOperationId(input.turn)) {
			return failedHarnessTurn(
				"invalid_operation",
				"The operation ID must identify its Session turn.",
				true,
			)
		}
		const existing = receipt(id)
		if (existing !== undefined) {
			return existing
		}
		if (fence.isCancelled(id)) {
			return cancelledOutcome(id)
		}
		if (!admits(input)) {
			return mismatch()
		}
		// A forced reset evicts the whole isolate, so no successor may enter while stop is pending.
		while (aborting.size > 0) {
			await Promise.all(aborting.values())
		}
		const latest = receipt(id)
		if (latest !== undefined) {
			return latest
		}
		if (fence.isCancelled(id)) {
			return cancelledOutcome(id)
		}
		const already = reported(id)
		const alreadyMcpErrors = reportedMcpErrors(id)
		const paused = pendingPause(id)
		if (paused !== undefined) {
			return paused
		}
		const previous = active.get(id)
		if (previous !== undefined) {
			return previous.outcome
		}
		const lastPause = storedPause(id)
		const currentSegment =
			segment ??
			(lastPause?.charged && lastPause.sealedSegment !== undefined
				? lastPause.sealedSegment + 1
				: 1)
		const stored = storedRequest(id)
		const pending = stored === undefined ? input : stored
		if (
			!isTurnRequest(pending) ||
			!admits(pending) ||
			pending.harness !== input.harness ||
			pending.operationId !== id ||
			pending.turn !== input.turn
		) {
			return mismatch()
		}
		if (hasImages(pending.images)) {
			const refusal = runtime.supportsImageInput(pending)
				? imageInputLimit({ text: pending.text, images: pending.images })
				: IMAGES_UNSUPPORTED
			if (refusal !== undefined) {
				return failedHarnessTurn(refusal.error_type, refusal.message, true)
			}
		}
		const binding = readModelBinding(storage.kv, MODEL_BINDING)
		const previousBinding = binding ?? lastRequest()
		if (previousBinding !== undefined && !sameModelBinding(previousBinding, pending)) {
			return failedHarnessTurn(
				"harness_model_mismatch",
				"This runtime session uses a different model or credential.",
				true,
			)
		}
		storage.transactionSync(() => {
			if (binding === undefined) {
				storage.kv.put(MODEL_BINDING, modelBindingOf(pending))
			}
			storage.kv.put(HARNESS, input.harness)
			storage.kv.put(requestKey(id), pending)
			storage.kv.put(LAST_OPERATION, id)
		})
		const cancellation: TurnCancellation = { controller: new AbortController() }
		const { signal } = cancellation.controller
		const closePreviews = previews?.start(id, pending.turn, currentSegment, signal)
		const work = (async () => {
			try {
				if (pending.modelCredentialId !== undefined && runtime.checkModelCredential !== undefined) {
					const usable = await runtime.checkModelCredential(pending, signal)
					signal.throwIfAborted()
					if (!usable) {
						if (lastPause !== undefined) {
							await (await getDriver(pending)).abort(id)
						}
						return finalize(id, unavailableModelCredential())
					}
				}
				const entered = await enterWorkspace(pending.turn)
				signal.throwIfAborted()
				if (!entered) {
					return finalize(id, interruptedTurn)
				}
				const engine = await getDriver(pending)
				while (aborting.size > 0) {
					await Promise.all(aborting.values())
				}
				signal.throwIfAborted()
				const submission = Promise.withResolvers<void | HarnessSubmissionFailure>()
				cancellation.submission = submission.promise
				const submit = async () => engine.submit(pending, signal)
				void submit().then(submission.resolve, submission.reject)
				const refused = await submission.promise
				signal.throwIfAborted()
				if (refused !== undefined) {
					return finalize(id, refused)
				}
				const outcome = await engine.settle(pending, signal, currentSegment)
				signal.throwIfAborted()
				const settled =
					outcome ??
					failedHarnessTurn("missing_operation", "The harness lost the submitted operation.")
				const confirmedLegacy = await actions.confirmLegacyEvents(
					pending,
					already,
					runtime.projectLegacyDiscovery,
					signal,
				)
				signal.throwIfAborted()
				const events = [
					...(settled.tool_events ?? []),
					...actions.events(pending, already, confirmedLegacy, settled.ok !== "paused"),
				].filter((event) => !already.has(event.tool_use_id))
				const mcpErrors = runtime
					.mcpErrors(pending.turn)
					.filter((error) => !alreadyMcpErrors.has(mcpServerErrorKey(error)))
				const declaredBytes = runtime.declaredBytes?.(pending.turn)
				const { tool_events: _events, mcp_errors: _errors, ...outcomeOfTurn } = settled
				return finalize(
					id,
					{
						...outcomeOfTurn,
						...(events.length === 0 ? {} : { tool_events: events }),
						...(mcpErrors.length === 0 ? {} : { mcp_errors: mcpErrors }),
						...(declaredBytes === undefined ? {} : { mcp_tool_bytes: declaredBytes }),
					},
					outcome !== null && engine.usageIsSegmentTotal === true,
				)
			} catch (error) {
				if (fence.isCancelled(id)) {
					return await cancelledOutcome(id)
				}
				throw error
			} finally {
				closePreviews?.()
				active.delete(id)
			}
		})()
		active.set(id, { outcome: work, cancellation })
		return work
	}
	return {
		harness,
		request,
		turnSignal: (id: string) => active.get(id)?.cancellation.controller.signal,
		history,
		pauseUsage,
		answerCall,
		pendingToolResultImages,
		run,
		closeUnsubmitted: (id: string) => {
			if (storedRequest(id) !== undefined) {
				return false
			}
			fence.markCancelled(id)
			return true
		},
		recover: (id: string, segment?: number): Promise<HarnessTurnOutcome | null> => {
			const usage = segment === undefined ? undefined : enterSegment(id, segment)
			if (usage !== undefined) {
				return Promise.resolve({
					ok: "paused",
					calls: [],
					pause_usage: usage,
				} satisfies HarnessTurnOutcome)
			}
			const existing = receipt(id)
			if (existing !== undefined) {
				return Promise.resolve(existing)
			}
			if (fence.isCancelled(id)) {
				return cancelledOutcome(id)
			}
			const pending = request(id)
			return pending === undefined ? Promise.resolve(null) : run(pending, segment)
		},
		abort,
		alarm: async () => {
			const pending = lastRequest()
			if (pending !== undefined) {
				reported(pending.operationId)
				const cancelled = fence.isCancelled(pending.operationId)
				if (cancelled) {
					await abort(pending.operationId)
				}
				if (pending.harness === "opencode") {
					await (await getDriver(pending)).alarm()
				} else if (!cancelled && pendingPause(pending.operationId) === undefined) {
					await run(pending)
				}
			}
		},
	}
}
