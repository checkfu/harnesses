import { SessionId } from "../src/Protocol/ProtocolSchemas.ts"
import { expect, it, vi } from "vitest"
import { makeDeepSeekReceipts, modelRequestsForTurn } from "../src/Harness/DeepSeek/RequestUsage.ts"
import { ModelSpendRefused } from "../src/Pi/ModelUsageCalls.ts"
import type { ModelUsageRecorder, SettleUsageInput } from "../src/Pi/ModelUsageCalls.ts"
import type { ModelPricingSnapshot } from "../src/Protocol/Pricing.ts"
import { emptyTokenCounts } from "../src/Protocol/Usage.ts"

const receiptsFor = (record: ModelUsageRecorder, rows = new Map<string, unknown>()) =>
	makeDeepSeekReceipts(
		{
			kv: {
				get: <T>(key: string) => rows.get(key) as T | undefined,
				put: (key: string, value: unknown) => {
					rows.set(key, structuredClone(value))
				},
				delete: (key: string) => rows.delete(key),
			},
			sync: async () => {},
		},
		record,
	)

it("recovers the known DeepSeek settlement when the ledger acknowledgement is lost", async () => {
	const rows = new Map<string, unknown>()
	const settle = vi.fn(async () => {})
	settle.mockRejectedValueOnce(new Error("Ledger acknowledgement was lost."))
	const record = { begin: vi.fn(async () => {}), settle }
	const receipts = receiptsFor(record, rows)
	const session_id = SessionId.make("sess_00000000000000000000000000000001")
	const request_id = crypto.randomUUID()
	const unknown: SettleUsageInput = {
		...emptyTokenCounts,
		session_id,
		request_id,
		usage_known: false,
		cost: { type: "unknown", micro_usd: null },
	}
	await receipts.begin({
		session_id,
		request_id,
		turn: 1,
		provider: "deepseek",
		model: "deepseek-flash",
		pricing_json: "{}",
	})
	await receipts.beforeDispatch(session_id, request_id)
	const known = { ...unknown, usage_known: true, input_tokens: 19, output_tokens: 7 }
	await expect(receipts.settle(known)).rejects.toThrow("Ledger acknowledgement was lost.")

	const restarted = receiptsFor(record, rows)
	await Promise.all([restarted.recover(), restarted.recover()])
	await restarted.recover()
	expect(record.begin).toHaveBeenCalledOnce()
	expect(settle.mock.calls).toEqual([[known], [known]])
	expect(rows.size).toBe(0)
})

it("does not contact the provider when an interrupted turn finishes accounting admission", async () => {
	const modelFetch = vi.fn(async () => new Response("Unexpected request."))
	const admitted = Promise.withResolvers<void>()
	const started = Promise.withResolvers<void>()
	const begin = vi.fn(() => {
		started.resolve()
		return admitted.promise
	})
	const settle = vi.fn(async () => {})
	const receipts = receiptsFor({ begin, settle })
	const controller = new AbortController()
	const observer = modelRequestsForTurn({
		session: "sess_00000000000000000000000000000001",
		turn: 1,
		provider: "deepseek",
		model: "deepseek-flash",
		active: () => true,
		receipts,
	})()
	try {
		const next = observer.dispatch(modelFetch, controller.signal)
		await started.promise
		await receipts.recover()
		expect(settle).not.toHaveBeenCalled()
		controller.abort()
		admitted.resolve()
		await expect(next).rejects.toMatchObject({ name: "AbortError" })
		await observer.close()
		expect(modelFetch).not.toHaveBeenCalled()
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				usage_known: true,
				close_unadmitted: true,
				input_tokens: 0,
				output_tokens: 0,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			}),
		)
	} finally {
		admitted.resolve()
	}
})

it.each([
	{
		name: "an explicit zero input and terminal output",
		start: { input_tokens: 0 },
		interim: undefined,
		terminal: { output_tokens: 0 },
		late: undefined,
		tail: undefined,
		reported: { inputTokens: 0, outputTokens: 0 },
		known: true,
	},
	{
		name: "a trailing input count in the same network chunk",
		start: {},
		interim: undefined,
		terminal: { output_tokens: 7 },
		late: undefined,
		tail: { type: "message_start", message: { usage: { input_tokens: 19 } } },
		reported: { inputTokens: 0, outputTokens: 7 },
		known: false,
	},
	{
		name: "an interim output count without a terminal one",
		start: { input_tokens: 19 },
		interim: { type: "message_delta", delta: {}, usage: { output_tokens: 5 } },
		terminal: {},
		late: undefined,
		tail: undefined,
		reported: { inputTokens: 19, outputTokens: 5 },
		known: false,
	},
	{
		name: "an output count that differs from the terminal count",
		start: { input_tokens: 19 },
		interim: undefined,
		terminal: { output_tokens: 7 },
		late: { type: "message_delta", delta: {}, usage: { output_tokens: 19 } },
		tail: undefined,
		reported: { inputTokens: 19, outputTokens: 19 },
		known: false,
	},
])("accounts for $name from the first complete message", async (input) => {
	const body = [
		{ type: "message_start", message: { usage: input.start } },
		input.interim,
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: input.terminal },
		input.late,
		{ type: "message_stop" },
		input.tail,
	]
		.flatMap((frame) => (frame === undefined ? [] : [`data: ${JSON.stringify(frame)}\n\n`]))
		.join("")
	const response = new Response(body, { headers: { "content-type": "text/event-stream" } })
	const settle = vi.fn(async () => {})
	const observer = modelRequestsForTurn({
		session: "sess_00000000000000000000000000000001",
		turn: 1,
		provider: "deepseek",
		model: "deepseek-flash",
		active: () => true,
		receipts: receiptsFor({ begin: async () => {}, settle }),
	})()
	const decorated = await observer.dispatch(async () => response)
	expect(await decorated.text()).toBe(body)
	await observer.onChunk({ type: "usage", usage: input.reported })
	await observer.close()
	expect(settle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			usage_known: input.known,
			input_tokens: 0,
			output_tokens: 0,
			cost: { type: "unknown", micro_usd: null },
		}),
	)
})

it("returns a terminal 403 refusal and recovers the unadmitted receipt on ModelSpendRefused", async () => {
	const rows = new Map<string, unknown>()
	const begin = vi.fn(async () => {
		throw new ModelSpendRefused({ reason: "budget_unavailable" })
	})
	const settle = vi.fn(async () => {})
	const receipts = receiptsFor({ begin, settle }, rows)
	const upstream = vi.fn(async () => new Response("unexpected"))
	const observer = modelRequestsForTurn({
		session: "sess_00000000000000000000000000000001",
		turn: 1,
		provider: "deepseek",
		model: "deepseek-chat",
		active: () => true,
		receipts,
	})()
	for (const response of [await observer.dispatch(upstream), await observer.dispatch(upstream)]) {
		expect(response.status).toBe(403)
		expect(response.headers.get("x-should-retry")).toBe("false")
	}
	await observer.close()
	expect(begin).toHaveBeenCalledOnce()
	expect(upstream).not.toHaveBeenCalled()
	expect(settle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ close_unadmitted: true }),
	)
	expect(rows.size).toBe(0)
})

it("estimates cost from catalog pricing when known and still prefers OpenRouter provider_reported cost", async () => {
	const knownPricing: ModelPricingSnapshot = {
		type: "catalog",
		currency: "USD",
		source: "catalog",
		per_million_tokens: {
			input: 1,
			output: 2,
			cache_read: 0.5,
			cache_write: 1,
		},
		tiers: [],
		image_output_per_million_tokens: null,
		long_cache_write_input_multiplier: 2,
	}
	const makeBody = (cost?: number) =>
		[
			{ type: "message_start", message: { usage: { input_tokens: 1_000_000 } } },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: 500_000, ...(cost === undefined ? {} : { cost }) },
			},
			{ type: "message_stop" },
		]
			.map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
			.join("")

	// Non-OpenRouter model with known pricing uses catalog_estimate: $1.00 + $1.00 = 2_000_000 micro_usd.
	const catalogSettle = vi.fn(async () => {})
	const catalogObserver = modelRequestsForTurn({
		session: "sess_00000000000000000000000000000001",
		turn: 1,
		provider: "deepseek",
		model: "deepseek-chat",
		pricing: knownPricing,
		active: () => true,
		receipts: receiptsFor({ begin: async () => {}, settle: catalogSettle }),
	})()
	const catalogRes = await catalogObserver.dispatch(
		async () => new Response(makeBody(), { headers: { "content-type": "text/event-stream" } }),
	)
	await catalogRes.text()
	await catalogObserver.onChunk({
		type: "usage",
		usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
	})
	await catalogObserver.close()
	expect(catalogSettle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			usage_known: true,
			cost: { type: "catalog_estimate", micro_usd: 2_000_000 },
		}),
	)

	// OpenRouter with usage.cost still prefers provider_reported.
	const openRouterSettle = vi.fn(async () => {})
	const openRouterObserver = modelRequestsForTurn({
		session: "sess_00000000000000000000000000000001",
		turn: 1,
		provider: "openrouter",
		model: "deepseek/deepseek-chat",
		pricing: knownPricing,
		active: () => true,
		receipts: receiptsFor({ begin: async () => {}, settle: openRouterSettle }),
	})()
	const openRouterRes = await openRouterObserver.dispatch(
		async () => new Response(makeBody(0.42), { headers: { "content-type": "text/event-stream" } }),
	)
	await openRouterRes.text()
	await openRouterObserver.onChunk({
		type: "usage",
		usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
	})
	await openRouterObserver.close()
	expect(openRouterSettle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			usage_known: true,
			cost: { type: "provider_reported", micro_usd: 420_000 },
		}),
	)
})
