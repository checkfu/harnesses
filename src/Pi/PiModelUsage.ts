import { emptyTokenCounts } from "../Protocol/Usage.ts"
import { withProviderStatus } from "../Providers/ProviderFailures.ts"
import { observeProviderRequests } from "../Providers/Runtime.ts"
import type { ModelPriceEvidence, ProviderRequestObserver } from "../Providers/Runtime.ts"
import { MAX_QUERY_INTEGER } from "../Protocol/Limits.ts"
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { requestCost, snapshotRequestPricing } from "./PiRequestPricing.ts"
import { cancelledRequest, unknownRequest } from "../Harness/ProviderUsageReceipts.ts"
import type { ProviderUsageRecorder } from "../Harness/ProviderUsageReceipts.ts"
import { TOOL_LIMIT_MESSAGE } from "../Harness/ToolLimit.ts"

const countsOf = (message: AssistantMessage | null) => {
	if (message === null) {
		return { usage_known: false, ...emptyTokenCounts }
	}
	const usage = message.usage
	const values = [
		usage.input,
		usage.output,
		usage.cacheRead,
		usage.cacheWrite,
		usage.cacheWrite1h ?? 0,
	]
	if (
		!values.every(
			(value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_QUERY_INTEGER,
		) ||
		(usage.cacheWrite1h ?? 0) > usage.cacheWrite ||
		values.every((value) => value === 0)
	) {
		return { usage_known: false, ...emptyTokenCounts }
	}
	return {
		usage_known: true,
		input_tokens: usage.input,
		output_tokens: usage.output,
		cache_read_input_tokens: usage.cacheRead,
		cache_creation_input_tokens: usage.cacheWrite,
		cache_creation_5m_input_tokens: usage.cacheWrite - (usage.cacheWrite1h ?? 0),
		cache_creation_1h_input_tokens: usage.cacheWrite1h ?? 0,
	}
}

const failed = (
	model: Model<Api>,
	errorMessage = "Model usage could not be recorded. The request was stopped.",
): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "error",
	errorMessage,
	timestamp: Date.now(),
})

// Pi's native compaction uses completeSimple, including after restoring a selected checkpoint.
export const deferSavedTurnCompaction = <M extends MutableModels>(
	models: M,
	savedTurn: () => boolean,
): M => ({
	...models,
	completeSimple: (model, context, options) =>
		savedTurn()
			? Promise.resolve(failed(model, "The saved turn cannot compact its connector history."))
			: models.completeSimple(model, context, options),
})

// A terminal event is released only after its receipt is durable. Tool loops
// cannot start another generation ahead of accounting for the previous one.
export const recordModelRequests = (
	models: MutableModels,
	sessionId: string,
	turn: () => number,
	pricingFor: (model: Model<Api>) => ModelPriceEvidence,
	recorder: ProviderUsageRecorder,
	toolLimitReached?: () => boolean,
): MutableModels => {
	const observe = <TApi extends Api>(
		model: Model<TApi>,
		signal: AbortSignal | undefined,
		start: (admitted: Model<TApi>, observe: ProviderRequestObserver) => AssistantMessageEventStream,
	) => {
		const output = createAssistantMessageEventStream()
		let request_id = crypto.randomUUID()
		const admittedModel: Model<TApi> = {
			...model,
			cost: {
				...model.cost,
				...(model.cost.tiers === undefined
					? {}
					: { tiers: model.cost.tiers.map((tier) => ({ ...tier })) }),
			},
		}
		const pricing = snapshotRequestPricing(admittedModel, pricingFor(admittedModel))
		const session_id = sessionId
		const input = {
			session_id,
			request_id,
			turn: turn(),
			provider: model.provider,
			model: model.id,
			pricing_json: JSON.stringify(pricing),
		}
		void (async () => {
			let admitted = false
			let settling = false
			let dispatched = false
			let cancelled = false
			let toolLimited = false
			let accountingFailed = false
			let status: number | undefined
			let transport: Promise<void> = Promise.resolve()
			const ensureActive = () => {
				if (signal?.aborted === true || turn() !== input.turn) {
					cancelled = !dispatched
					throw new Error("The model request's turn has ended.")
				}
				if (toolLimitReached?.() === true) {
					toolLimited = true
					cancelled = !dispatched
					throw new Error(TOOL_LIMIT_MESSAGE)
				}
			}
			const observe: ProviderRequestObserver = (send) => {
				const sent = transport.then(async () => {
					if (accountingFailed) {
						throw new Error("Model usage could not be recorded. The request was stopped.")
					}
					ensureActive()
					if (dispatched) {
						// A retry or codec fallback has no usage receipt for the earlier
						// attempt. Keep that uncertainty and admit the next dispatch anew.
						try {
							settling = true
							await recorder.settle({
								session_id,
								request_id,
								...unknownRequest,
							})
							request_id = crypto.randomUUID()
							admitted = false
							dispatched = false
							ensureActive()
							await recorder.begin({ ...input, request_id })
							admitted = true
							settling = false
						} catch {
							accountingFailed = true
							throw new Error("Model usage could not be recorded. The request was stopped.")
						}
					}
					ensureActive()
					try {
						await recorder.beforeDispatch?.(session_id, request_id)
					} catch {
						accountingFailed = true
						throw new Error("Model usage could not be recorded. The request was stopped.")
					}
					ensureActive()
					dispatched = true
					status = undefined
					const response = await send()
					status = response.status
					return response
				})
				transport = sent.then(
					() => undefined,
					() => undefined,
				)
				return sent
			}
			try {
				ensureActive()
				await recorder.begin(input)
				admitted = true
				ensureActive()
				const source = start(admittedModel, observe)
				let terminal = false
				for await (const event of source) {
					if (event.type === "done" || event.type === "error") {
						await transport
						if (accountingFailed || !admitted) {
							throw new Error("Model usage admission or settlement failed.")
						}
						const message = event.type === "done" ? event.message : event.error
						if (event.type === "error" && status !== undefined && status >= 400) {
							withProviderStatus(event.error, status)
						}
						const counts = countsOf(message)
						settling = true
						await recorder.settle({
							session_id,
							request_id,
							...(cancelled
								? cancelledRequest
								: {
										...counts,
										cost: requestCost(
											pricing,
											counts.usage_known || message.usage.cost.totalFromProvider === true
												? message.usage
												: null,
										),
									}),
						})
						terminal = true
					}
					output.push(event)
				}
				if (!terminal) {
					throw new Error("The model stream ended without a receipt.")
				}
				output.end()
			} catch {
				// A transport loss may leave a pending receipt. Never overwrite an
				// attempted known settlement with fabricated zero usage or cost.
				if (admitted && !settling) {
					try {
						await recorder.settle({
							session_id,
							request_id,
							...(cancelled ? cancelledRequest : unknownRequest),
						})
					} catch {
						/* Keep the pending receipt visible. */
					}
				}
				const message = failed(model, toolLimited ? TOOL_LIMIT_MESSAGE : undefined)
				output.push({ type: "error", reason: "error", error: message })
				output.end()
			}
		})()
		return output
	}
	const recorded: MutableModels = {
		...models,
		streamSimple: (model, context, options) =>
			observe(model, options?.signal, (admitted, observer) =>
				models.streamSimple(admitted, context, observeProviderRequests(options, observer)),
			),
		stream: (model, context, options) =>
			observe(model, options?.signal, (admitted, observer) =>
				models.stream(admitted, context, observeProviderRequests(options, observer)),
			),
		completeSimple: (model, context, options) =>
			recorded.streamSimple(model, context, options).result(),
		complete: (model, context, options) => recorded.stream(model, context, options).result(),
	}
	return recorded
}
