import { emptyTokenCounts } from "../../Protocol/Usage.ts"
import { MAX_NATIVE_REQUEST_BYTES } from "../../Protocol/Native.ts"
import { MAX_QUERY_INTEGER } from "../../Protocol/Limits.ts"
import type { ModelPricingSnapshot } from "../../Protocol/Pricing.ts"
import type { DeepSeekRequestObserver, StreamChunk } from "@checkfu/deepseek-durable-objects/engine"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Sse from "effect/encoding/Sse"
import { isModelSpendRefused } from "../../Pi/ModelUsageCalls.ts"
import type { ModelUsageRecorder, SettleUsageInput } from "../../Pi/ModelUsageCalls.ts"
import { providerReportedCost } from "../../Pi/PiRequestPricing.ts"
import type { ModelReceiptStorage } from "../ModelReceiptCheckpoint.ts"
import {
	modelRequestCost,
	modelSpendRefusalResponse,
	providerModelPrice,
} from "../ProviderModelUsage.ts"
import { cancelledRequest, makeProviderUsageReceipts } from "../ProviderUsageReceipts.ts"
import { TOOL_LIMIT_MESSAGE } from "../ToolLimit.ts"

type Usage = Extract<StreamChunk, { type: "usage" }>["usage"]

interface Attempt {
	readonly id: string
	readonly admission: Promise<void>
	dispatched: boolean
	matchesUsage?: (usage: Usage) => boolean
	reportedCost?: () => number | undefined
	settlement?: Promise<void>
}

const usageCounters = Schema.Struct({
	input_tokens: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_QUERY_INTEGER })),
	),
	output_tokens: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_QUERY_INTEGER })),
	),
	cost: Schema.optionalKey(Schema.Unknown),
})

const decodeUsageFrame = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Union([
			Schema.Struct({
				type: Schema.Literal("message_start"),
				message: Schema.Struct({ usage: Schema.optionalKey(usageCounters) }),
			}),
			Schema.Struct({
				type: Schema.Literal("message_delta"),
				delta: Schema.Struct({ stop_reason: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
				usage: Schema.optionalKey(usageCounters),
			}),
			Schema.Struct({ type: Schema.Literal("message_stop") }),
		]),
	),
)

// The adapter validates the totals but fills omitted counters with zero. Observe field
// presence on the wire before handing the same bytes to the adapter.
const observeUsagePresence = (body: ReadableStream<Uint8Array>) => {
	let inputTokens: number | undefined
	let terminalOutputTokens: number | undefined
	let terminalCost: number | undefined
	let observing = true
	let stopped = false
	const decoder = new TextDecoder()
	const parser = Sse.makeParser(
		(event) => {
			if (
				stopped ||
				event._tag !== "Event" ||
				!["message", "message_start", "message_delta", "message_stop"].includes(event.event)
			) {
				return
			}
			const frame = Option.getOrUndefined(decodeUsageFrame(event.data))
			if (frame?.type === "message_stop") {
				stopped = true
				return
			}
			const usage = frame?.type === "message_start" ? frame.message.usage : frame?.usage
			inputTokens = usage?.input_tokens ?? inputTokens
			if (frame?.type === "message_delta" && typeof frame.delta.stop_reason === "string") {
				terminalOutputTokens = usage?.output_tokens
				const cost = usage?.cost
				terminalCost = typeof cost === "number" ? cost : undefined
			}
		},
		{ maxEventSize: MAX_NATIVE_REQUEST_BYTES },
	)
	const stream = body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(bytes, controller) {
				if (observing && !stopped) {
					const error = parser.feed(decoder.decode(bytes, { stream: true }))
					if (error !== undefined || stopped) {
						observing = false
						parser.reset()
					}
				}
				controller.enqueue(bytes)
			},
		}),
	)
	return {
		stream,
		matches: (usage: Usage) =>
			stopped && inputTokens === usage.inputTokens && terminalOutputTokens === usage.outputTokens,
		reportedCost: () => (stopped ? terminalCost : undefined),
	}
}

const knownUsage = (usage: Usage | undefined) => {
	if (usage === undefined) {
		return undefined
	}
	const counts = [
		usage.inputTokens,
		usage.outputTokens,
		usage.cacheReadTokens ?? 0,
		usage.cacheWriteTokens ?? 0,
	]
	return counts.every(
		(count) => Number.isSafeInteger(count) && count >= 0 && count <= MAX_QUERY_INTEGER,
	)
		? usage
		: undefined
}

export const makeDeepSeekReceipts = (storage: ModelReceiptStorage, record: ModelUsageRecorder) =>
	makeProviderUsageReceipts(storage, "dsh-pending-model-receipt", record)

export const modelRequestsForTurn = (options: {
	readonly session: string
	readonly turn: number
	readonly provider: string
	readonly model: string
	readonly pricing?: ModelPricingSnapshot
	readonly active: () => boolean
	readonly toolLimitReached?: () => boolean
	readonly onSpendRefused?: () => void
	readonly receipts: ReturnType<typeof makeDeepSeekReceipts>
}) => {
	const { session: session_id, turn, provider, model, active, receipts } = options
	const pricing = options.pricing ?? providerModelPrice(provider, model)
	const pricing_json = JSON.stringify(pricing)
	const receiptOf = (
		request_id: string,
		dispatched: boolean,
		usage?: Usage,
		cost?: number,
	): SettleUsageInput => {
		if (!dispatched) {
			return { session_id, request_id, ...cancelledRequest, close_unadmitted: true }
		}
		const cacheWrite = usage?.cacheWriteTokens ?? 0
		const counts =
			usage === undefined
				? undefined
				: {
						...emptyTokenCounts,
						input_tokens: usage.inputTokens,
						output_tokens: usage.outputTokens,
						cache_read_input_tokens: usage.cacheReadTokens ?? 0,
						cache_creation_input_tokens: cacheWrite,
						cache_creation_5m_input_tokens: cacheWrite,
					}
		return {
			session_id,
			request_id,
			usage_known: counts !== undefined,
			...(counts ?? emptyTokenCounts),
			cost:
				counts !== undefined && cost !== undefined
					? providerReportedCost(cost)
					: modelRequestCost(pricing, counts),
		}
	}
	let meteringFailure: "budget" | "accounting" | undefined
	const failed = (error: unknown) => {
		meteringFailure = "accounting"
		throw error
	}

	return (): DeepSeekRequestObserver => {
		let open = true
		let attempt: Attempt | undefined
		const settle = async (reported?: Usage) => {
			const current = attempt
			if (current === undefined) {
				return
			}
			current.settlement ??= current.admission
				.then(
					() => {
						const usage =
							reported !== undefined && current.matchesUsage?.(reported) === true
								? knownUsage(reported)
								: undefined
						const cost =
							usage !== undefined && provider === "openrouter"
								? current.reportedCost?.()
								: undefined
						return receipts.settle(receiptOf(current.id, current.dispatched, usage, cost))
					},
					() => receipts.recover(),
				)
				.catch(failed)
			await current.settlement
		}
		const check = (signal?: AbortSignal | null) => {
			signal?.throwIfAborted()
			if (!open || !active() || meteringFailure === "accounting") {
				throw new Error("The provider request could not be admitted for this turn.")
			}
		}
		const dispatch: DeepSeekRequestObserver["dispatch"] = async (send, signal) => {
			check(signal)
			if (meteringFailure === "budget") {
				return modelSpendRefusalResponse()
			}
			// An adapter retry is a distinct HTTP attempt. Close the earlier receipt first.
			await settle()
			check(signal)
			if (options.toolLimitReached?.() === true) {
				throw new Error(TOOL_LIMIT_MESSAGE)
			}
			const request_id = crypto.randomUUID()
			const request: Attempt = {
				id: request_id,
				admission: receipts.begin({ session_id, request_id, turn, provider, model, pricing_json }),
				dispatched: false,
			}
			attempt = request
			try {
				await request.admission
			} catch (error) {
				if (isModelSpendRefused(error)) {
					meteringFailure = "budget"
					options.onSpendRefused?.()
					attempt = undefined
					await receipts.recover().catch(() => undefined)
					return modelSpendRefusalResponse()
				}
				meteringFailure = "accounting"
				throw error
			}
			check(signal)
			await receipts.beforeDispatch(session_id, request_id)
			check(signal)
			request.dispatched = true
			const response = await send()
			if (!response.ok || response.body === null) {
				return response
			}
			const usage = observeUsagePresence(response.body)
			request.matchesUsage = usage.matches
			request.reportedCost = usage.reportedCost
			return new Response(usage.stream, response)
		}
		return {
			dispatch,
			onChunk: async (chunk) => {
				if (chunk.type === "usage") {
					await settle(chunk.usage)
				}
			},
			close: async () => {
				open = false
				await settle()
			},
		}
	}
}
