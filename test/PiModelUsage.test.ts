import { SessionId } from "../src/Protocol/ProtocolSchemas.ts"
import { BUILTIN_PROVIDERS, getOpenRouterCatalogIndex } from "../src/Providers/Catalog.ts"
import {
	createProviderModels,
	modelPriceEvidence,
	synthesizeProviderModel,
} from "../src/Providers/Runtime.ts"
import type { ProviderSpec } from "../src/Providers/Catalog.ts"
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { ModelSpendRefused } from "../src/Pi/ModelUsageCalls.ts"
import type { BeginUsageInput, SettleUsageInput } from "../src/Pi/ModelUsageCalls.ts"
import { deferSavedTurnCompaction } from "../src/LegacyDiscovery/index.ts"
import { recordModelRequests } from "../src/Pi/PiModelUsage.ts"
import { requestCost, snapshotRequestPricing } from "../src/Pi/PiRequestPricing.ts"
import { MODEL_SPEND_REFUSAL_MESSAGE } from "../src/Harness/ProviderModelUsage.ts"
import { makeProviderUsageReceipts, unknownRequest } from "../src/Harness/ProviderUsageReceipts.ts"
import { providerFailureOf } from "../src/Providers/ProviderFailures.ts"

const config = { env: {} }
const modelOf = (): Model<Api> => {
	const model = createProviderModels(config).getModel("openai", "gpt-4o-mini")
	if (model === undefined) {
		throw new Error("The pinned catalog fixture is missing.")
	}
	return {
		...model,
		cost: {
			input: 2,
			output: 8,
			cacheRead: 0.5,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 16, cacheRead: 1, cacheWrite: 5 }],
		},
	}
}

const usage = (changes: Partial<Usage> = {}): Usage => ({
	input: 10,
	output: 2,
	cacheRead: 4,
	cacheWrite: 5,
	cacheWrite1h: 2,
	totalTokens: 21,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	...changes,
})

const messageOf = (
	model: Model<Api>,
	changes: Partial<AssistantMessage> = {},
): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text: "Reviewed the source." }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	timestamp: Date.now(),
	stopReason: "stop",
	usage: usage(),
	...changes,
})

it("stops a restored compaction before dispatch while a saved turn is active", async () => {
	const model = modelOf()
	const received = messageOf(model)
	let requests = 0
	const provider: MutableModels = {
		...createProviderModels(config),
		completeSimple: async () => {
			requests++
			return received
		},
	}
	let saved = true
	const models = deferSavedTurnCompaction(provider, () => saved)
	expect(models.streamSimple).toBe(provider.streamSimple)
	expect(await models.completeSimple(model, { messages: [] })).toMatchObject({
		stopReason: "error",
		errorMessage: "The saved turn cannot compact its connector history.",
	})
	expect(requests).toBe(0)
	saved = false
	expect(await models.completeSimple(model, { messages: [] })).toBe(received)
	expect(requests).toBe(1)
})

it.each([
	[0.000123, 123],
	[0.00012299999999999998, 123],
	[0.00012300000000000004, 124],
	[1e-7, 1],
	[0, 0],
	[Number.MAX_VALUE, null],
	[Number.POSITIVE_INFINITY, null],
])("ceilings provider decimal cost %s once", (total, expected) => {
	const usageWithCost = usage({ cost: { ...usage().cost, total, totalFromProvider: true } })
	const cost = requestCost({ type: "unknown", reason: "price_unavailable" }, usageWithCost)
	expect(cost).toEqual({
		type: expected === null ? "unknown" : "provider_reported",
		micro_usd: expected,
	})
})

it.each([
	[0.55, 0, 100, 0, 55],
	[0.29, 0.26, 100, 100, 55],
	[0.29, 0.26000000000000006, 100, 100, 56],
	[0.29, 0.25999999999999995, 100, 100, 55],
	[1e-7, 0, 10_000_000, 0, 1],
	[Number.MAX_VALUE, 0, 2, 0, null],
	[0, 0, 100, 100, 0],
])(
	"combines token terms at decimal rates %s and %s before rounding",
	(inputRate, outputRate, input, output, expected) => {
		const model = {
			...modelOf(),
			cost: { input: inputRate, output: outputRate, cacheRead: 0, cacheWrite: 0 },
		}
		const price = snapshotRequestPricing(model, {
			type: "catalog",
			source: "fixture",
			explicitlyFree: true,
		})
		const counts = usage({ input, output, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 })
		expect(requestCost(price, counts)).toEqual({
			type: expected === null ? "unknown" : "catalog_estimate",
			micro_usd: expected,
		})
	},
)

it("uses the admitted rates, tiers and cache retention while retaining unknown and reported prices", () => {
	const model = modelOf()
	const snapshot = snapshotRequestPricing(model, modelPriceEvidence(config, model))
	const installed: { readonly name: string; readonly version: string } = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.resolve("@earendil-works/pi-ai")), "utf8"),
	)
	expect(snapshot).toMatchObject({ source: `${installed.name}@${installed.version}` })
	model.cost.input = 999
	model.cost.tiers![0]!.input = 999
	// 10*2 input + 2*8 output + 4*.5 reads + 3*2.5 short writes + 2*2*2 long writes.
	expect(requestCost(snapshot, usage())).toEqual({ type: "catalog_estimate", micro_usd: 54 })
	// Exactly 200k input uses base rates; strictly above uses the captured higher tier.
	expect(
		requestCost(
			snapshot,
			usage({ input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }),
		),
	).toEqual({ type: "catalog_estimate", micro_usd: 400_000 })
	expect(
		requestCost(
			snapshot,
			usage({ input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }),
		),
	).toEqual({ type: "catalog_estimate", micro_usd: 800_004 })
	const unlisted = createProviderModels(config).getModel("openai", "future-model")!
	const absent = snapshotRequestPricing(unlisted, modelPriceEvidence(config, unlisted))
	expect(absent).toEqual({ type: "unknown", reason: "unlisted_model" })
	expect(requestCost(absent, usage())).toEqual({ type: "unknown", micro_usd: null })
	expect(
		requestCost(
			absent,
			usage({
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0.0000011,
					totalFromProvider: true,
				},
			}),
		),
	).toEqual({ type: "provider_reported", micro_usd: 2 })
	expect(requestCost(snapshot, null)).toEqual({ type: "unknown", micro_usd: null })
	expect(
		requestCost(
			snapshot,
			usage({
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: -0.00000001,
					totalFromProvider: true,
				},
			}),
		),
	).toEqual({ type: "unknown", micro_usd: null })
	expect(requestCost(snapshot, usage({ input: Number.NaN }))).toEqual({
		type: "unknown",
		micro_usd: null,
	})
	const custom: ProviderSpec = {
		id: "local",
		name: "Local",
		source: "custom",
		defaultFormat: "openai-completions",
		formats: ["openai-completions"],
		baseUrl: "https://model.test/v1",
		auth: { kind: "none" },
		allowUnlistedModels: true,
	}
	const customConfig = { env: {}, customProviders: [custom] }
	const customModel = createProviderModels(customConfig).getModel("local", "gpt-4o-mini")!
	expect(
		snapshotRequestPricing(customModel, modelPriceEvidence(customConfig, customModel)),
	).toEqual({ type: "unknown", reason: "custom_provider" })
	const zero = { ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
	expect(snapshotRequestPricing(zero, modelPriceEvidence(config, zero))).toEqual({
		type: "unknown",
		reason: "price_unavailable",
	})
	const free = snapshotRequestPricing(zero, {
		type: "catalog",
		source: "explicit-free-fixture",
		explicitlyFree: true,
	})
	expect(requestCost(free, usage())).toEqual({ type: "catalog_estimate", micro_usd: 0 })
})

const openRouterFreeId = "baidu/ernie-5.5-flash-preview:free"
const openRouterPaidId = "aion-labs/aion-2.0"
const openRouterRoutes = [
	["openrouter", ""],
	["cloudflare-ai-gateway", "openrouter/"],
] as const

it.each(openRouterRoutes)("prices exact OpenRouter models through %s", (provider, prefix) => {
	const catalog = getOpenRouterCatalogIndex()
	const spec = BUILTIN_PROVIDERS.find(({ id }) => id === provider)!
	const charge = (id: string) => {
		expect(catalog.has(id)).toBe(true)
		const model = synthesizeProviderModel(spec, prefix + id, config)!
		const pricing = snapshotRequestPricing(model, modelPriceEvidence(config, model))
		const counts = usage({
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			cacheWrite1h: 0,
			totalTokens: 120,
		})
		return requestCost(pricing, counts)
	}
	expect(charge(openRouterPaidId)).toEqual({ type: "catalog_estimate", micro_usd: 112 })
	expect(charge(openRouterFreeId)).toEqual({ type: "catalog_estimate", micro_usd: 0 })
})

it("settles estimated, reported and unresolved charges for an exact free catalog model", async () => {
	const models = createProviderModels(config)
	const model = models.getModel("openrouter", openRouterFreeId)!
	const starts: Array<BeginUsageInput> = []
	const receipts: Array<SettleUsageInput> = []
	const completions = [
		usage(),
		usage({ cost: { ...usage().cost, total: 0.000123, totalFromProvider: true } }),
		usage({ cost: { ...usage().cost, total: 0, totalFromProvider: true } }),
		usage({ input: Number.NaN }),
	]
	models.streamSimple = () => {
		const stream = createAssistantMessageEventStream()
		const message = messageOf(model, { usage: completions.shift()! })
		stream.push({ type: "done", reason: "stop", message })
		return stream
	}
	const recorded = recordModelRequests(
		models,
		"sess_free_catalog",
		() => 1,
		(model) => modelPriceEvidence(config, model),
		{
			begin: async (input) => {
				starts.push(input)
			},
			settle: async (input) => {
				receipts.push(input)
			},
		},
	)
	const requests = completions.length
	for (let index = 0; index < requests; index += 1) {
		await recorded.completeSimple(model, { messages: [] })
	}
	expect(starts).toHaveLength(4)
	for (const { pricing_json } of starts) {
		expect(JSON.parse(pricing_json)).toMatchObject({
			type: "catalog",
			per_million_tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
		})
	}
	expect(receipts.map(({ cost, usage_known }) => [cost.type, cost.micro_usd, usage_known])).toEqual(
		[
			["catalog_estimate", 0, true],
			["provider_reported", 123, true],
			["provider_reported", 0, true],
			["unknown", null, false],
		],
	)
})

it("records two exact decimal provider receipts independently", async () => {
	const models = createProviderModels(config)
	const model = modelOf()
	const receipts: Array<SettleUsageInput> = []
	models.streamSimple = () => {
		const stream = createAssistantMessageEventStream()
		const message = messageOf(model, {
			usage: usage({ cost: { ...usage().cost, total: 0.000123, totalFromProvider: true } }),
		})
		stream.push({ type: "done", reason: "stop", message })
		return stream
	}
	const recorded = recordModelRequests(
		models,
		"sess_decimal",
		() => 1,
		() => ({
			type: "unknown",
			reason: "price_unavailable",
		}),
		{
			begin: async () => {},
			settle: async (input) => {
				receipts.push(input)
			},
		},
	)
	await recorded.streamSimple(model, { messages: [] }).result()
	await recorded.streamSimple(model, { messages: [] }).result()
	expect(new Set(receipts.map(({ request_id }) => request_id)).size).toBe(2)
	expect(receipts.map(({ cost }) => cost)).toEqual([
		{ type: "provider_reported", micro_usd: 123 },
		{ type: "provider_reported", micro_usd: 123 },
	])
})

it("admits before dispatch and settles before a tool loop can observe completion", async () => {
	const models = createProviderModels(config)
	const model = modelOf()
	const begun = Promise.withResolvers<void>()
	const admission = Promise.withResolvers<void>()
	const settlement = Promise.withResolvers<void>()
	const settling = Promise.withResolvers<void>()
	const starts: Array<BeginUsageInput> = []
	const finishes: Array<SettleUsageInput> = []
	let dispatched = 0
	const dispatchedModels: Array<string> = []
	models.streamSimple = (admitted) => {
		dispatched++
		dispatchedModels.push(admitted.id)
		const stream = createAssistantMessageEventStream()
		const message = messageOf(model)
		stream.push({ type: "start", partial: message })
		stream.push({ type: "done", reason: "stop", message })
		return stream
	}
	const recorded = recordModelRequests(
		models,
		"sess_metered",
		() => 2,
		(model) => modelPriceEvidence(config, model),
		{
			begin: async (input) => {
				starts.push(input)
				begun.resolve()
				await admission.promise
			},
			settle: async (input) => {
				finishes.push(input)
				settling.resolve()
				await settlement.promise
			},
		},
	)
	const stream = recorded.streamSimple(model, { messages: [] })
	await begun.promise
	expect(dispatched).toBe(0)
	model.cost.input = 1000
	model.id = "changed-after-admission"
	admission.resolve()
	await settling.promise
	let completed = false
	const result = stream.result().then((message) => {
		completed = true
		return message
	})
	await Promise.resolve()
	expect(completed).toBe(false)
	expect(finishes[0]).toMatchObject({
		session_id: "sess_metered",
		request_id: starts[0]!.request_id,
		usage_known: true,
		input_tokens: 10,
		cache_creation_5m_input_tokens: 3,
		cache_creation_1h_input_tokens: 2,
		cost: { type: "catalog_estimate", micro_usd: 54 },
	})
	settlement.resolve()
	expect((await result).content).toEqual([{ type: "text", text: "Reviewed the source." }])
	expect(dispatched).toBe(1)
	expect(dispatchedModels).toEqual(["gpt-4o-mini"])
	expect(JSON.parse(starts[0]!.pricing_json).per_million_tokens.input).toBe(2)
	// The second generation in this turn gets its own receipt and current price.
	model.id = "gpt-4o-mini"
	await recorded.completeSimple(model, { messages: [] })
	expect(starts).toHaveLength(2)
	expect(new Set(starts.map((input) => input.request_id)).size).toBe(2)
	expect(finishes[1]!.cost).toEqual({ type: "catalog_estimate", micro_usd: 14_026 })
})

it("stops on admission or settlement failure and never invents a free failed response", async () => {
	const models = createProviderModels(config)
	const model = modelOf()
	let dispatched = 0
	models.streamSimple = () => {
		dispatched++
		const stream = createAssistantMessageEventStream()
		stream.push({ type: "done", reason: "stop", message: messageOf(model) })
		return stream
	}
	const denied = recordModelRequests(
		models,
		"sess_denied",
		() => 1,
		(model) => modelPriceEvidence(config, model),
		{
			begin: () => Promise.reject(new Error("private admission failure")),
			settle: () => Promise.reject(new Error("Unexpected settlement")),
		},
	)
	const refused = await denied.completeSimple(model, { messages: [] })
	expect(dispatched).toBe(0)
	expect(refused.stopReason).toBe("error")
	expect(JSON.stringify(refused)).not.toContain("private admission failure")
	const attempts: Array<SettleUsageInput> = []
	const failed = recordModelRequests(
		models,
		"sess_failed",
		() => 1,
		(model) => modelPriceEvidence(config, model),
		{
			begin: () => Promise.resolve(),
			settle: (input) => {
				attempts.push(input)
				return Promise.reject(new Error("private transport failure"))
			},
		},
	)
	const lost = await failed.completeSimple(model, { messages: [] })
	expect(dispatched).toBe(1)
	expect(lost.stopReason).toBe("error")
	expect(attempts).toHaveLength(1)
	expect(attempts[0]!.cost).toEqual({ type: "catalog_estimate", micro_usd: 54 })
	// A transport throw after admission leaves an explicit unpriced settlement.
	models.streamSimple = () => {
		throw new Error("private provider failure")
	}
	const missing: Array<SettleUsageInput> = []
	const unavailable = recordModelRequests(
		models,
		"sess_unavailable",
		() => 1,
		(model) => modelPriceEvidence(config, model),
		{
			begin: () => Promise.resolve(),
			settle: async (input) => {
				missing.push(input)
			},
		},
	)
	expect((await unavailable.completeSimple(model, { messages: [] })).stopReason).toBe("error")
	expect(missing).toHaveLength(1)
	expect(missing[0]).toMatchObject({
		usage_known: false,
		cost: { type: "unknown", micro_usd: null },
	})
})

it("keeps the known receipt across a lost acknowledgement and skips live requests during recovery", async () => {
	const data = new Map<string, unknown>()
	const storage = {
		kv: {
			get: <T>(key: string) => data.get(key) as T | undefined,
			put: (key: string, value: unknown) => {
				data.set(key, value)
			},
			delete: (key: string) => data.delete(key),
		},
		sync: () => Promise.resolve(),
	}
	const attempts: Array<SettleUsageInput> = []
	const recorder = {
		begin: async (input: BeginUsageInput) => {
			expect([...data.values()]).toMatchObject([
				{ request_id: input.request_id, close_unadmitted: true },
			])
		},
		settle: async (input: SettleUsageInput) => {
			attempts.push(input)
			if (attempts.length === 1) {
				throw new Error("Settlement acknowledgement was lost")
			}
		},
	}
	const original = makeProviderUsageReceipts(storage, "pi-pending-model-receipt", recorder)
	const session_id = SessionId.make("sess_ledger")
	const request_id = crypto.randomUUID()
	await original.begin({
		session_id,
		request_id,
		turn: 1,
		provider: "openai",
		model: "gpt-4o-mini",
		pricing_json: "{}",
	})
	await original.beforeDispatch(session_id, request_id)
	expect([...data.values()]).toEqual([{ session_id, request_id, ...unknownRequest }])
	await original.recover()
	expect(attempts).toEqual([])
	const known = {
		session_id,
		request_id,
		...unknownRequest,
		usage_known: true,
		input_tokens: 10,
		output_tokens: 2,
		cost: { type: "catalog_estimate", micro_usd: 5 },
	} satisfies SettleUsageInput
	await expect(original.settle(known)).rejects.toThrow("Settlement acknowledgement was lost")
	const reopened = makeProviderUsageReceipts(storage, "pi-pending-model-receipt", recorder)
	await Promise.all([reopened.recover(), reopened.recover()])
	expect(attempts).toEqual([known, known])
	expect(data.size).toBe(0)
})

const completedProviderResponse = (id: string, modelId: string): Response => {
	return new Response(
		"data: " +
			JSON.stringify({
				type: "response.completed",
				response: {
					id,
					status: "completed",
					model: modelId,
					output: [],
					usage: {
						input_tokens: 4,
						output_tokens: 2,
						total_tokens: 6,
						input_tokens_details: { cached_tokens: 0 },
						output_tokens_details: { reasoning_tokens: 0 },
					},
				},
			}) +
			"\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	)
}

it("does not resend a started request when the provider SDK tries again", async () => {
	const models = createProviderModels(config)
	const model = modelOf()
	const starts: Array<BeginUsageInput> = []
	const finishes: Array<SettleUsageInput> = []
	const admittedAtDispatch: Array<number> = []
	const recorded = recordModelRequests(
		models,
		"sess_retry_metered",
		() => 1,
		(model) => modelPriceEvidence(config, model),
		{
			begin: async (input) => {
				starts.push(input)
			},
			settle: async (input) => {
				finishes.push(input)
			},
		},
	)
	const message = await recorded.completeSimple(
		model,
		{ messages: [{ role: "user", content: "Review the source.", timestamp: 0 }] },
		{
			apiKey: "fixture-provider-key",
			maxRetries: 1,
			fetch: async () => {
				admittedAtDispatch.push(starts.length)
				if (admittedAtDispatch.length === 1) {
					return new Response(
						JSON.stringify({ error: { message: "Try again.", type: "server_error" } }),
						{
							status: 503,
							headers: { "content-type": "application/json", "retry-after-ms": "1" },
						},
					)
				}
				return completedProviderResponse("resp_duplicate", model.id)
			},
		},
	)
	expect(admittedAtDispatch).toEqual([1])
	expect(message.stopReason).toBe("error")
	expect(starts).toHaveLength(1)
	expect(finishes).toMatchObject([
		{
			request_id: starts[0]?.request_id,
			usage_known: false,
			cost: { type: "unknown", micro_usd: null },
		},
	])
})

it.each(["interrupted", "replaced"] as const)(
	"does not send provider HTTP when the originating turn was %s during admission",
	async (change) => {
		const models = createProviderModels(config)
		const model = modelOf()
		const requested = Promise.withResolvers<void>()
		const admission = Promise.withResolvers<void>()
		const abort = new AbortController()
		const starts: Array<BeginUsageInput> = []
		const settled: Array<SettleUsageInput> = []
		let turn = 1
		let dispatches = 0
		const recorder = recordModelRequests(
			models,
			"sess_interrupted",
			() => turn,
			(model) => modelPriceEvidence(config, model),
			{
				begin: (input) => {
					starts.push(input)
					requested.resolve()
					return admission.promise
				},
				settle: async (input) => {
					settled.push(input)
				},
			},
		)
		const reply = recorder.completeSimple(
			model,
			{
				messages: [{ role: "user", content: "Review the source.", timestamp: 0 }],
			},
			{
				signal: abort.signal,
				apiKey: "fixture-provider-key",
				maxRetries: 0,
				fetch: async () => {
					dispatches++
					return completedProviderResponse("resp_cancelled_turn", model.id)
				},
			},
		)
		await requested.promise
		if (change === "interrupted") {
			abort.abort()
		} else {
			turn += 1
		}
		admission.resolve()
		const result = await reply
		expect(dispatches).toBe(0)
		expect(["aborted", "error"]).toContain(result.stopReason)
		expect(starts).toHaveLength(1)
		expect(settled).toHaveLength(1)
		expect(settled[0]).toMatchObject({
			session_id: "sess_interrupted",
			request_id: starts[0]!.request_id,
			usage_known: true,
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_creation_5m_input_tokens: 0,
			cache_creation_1h_input_tokens: 0,
			cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
		})
	},
)

it("preserves ModelSpendRefused as a non-retryable billing_error without settling", async () => {
	const models = createProviderModels(config)
	const model = modelOf()
	let dispatched = 0
	models.streamSimple = () => {
		dispatched += 1
		return createAssistantMessageEventStream()
	}
	let settled = 0
	const guarded = recordModelRequests(
		models,
		"sess_spend_refused",
		() => 1,
		(entry) => modelPriceEvidence(config, entry),
		{
			begin: () => Promise.reject(new ModelSpendRefused({ reason: "budget_unavailable" })),
			settle: async () => {
				settled += 1
			},
		},
	)
	const refused = await guarded.completeSimple(model, { messages: [] })
	expect(dispatched).toBe(0)
	expect(settled).toBe(0)
	expect(refused.stopReason).toBe("error")
	expect(refused.errorMessage).toBe(MODEL_SPEND_REFUSAL_MESSAGE)
	expect(providerFailureOf(refused)).toEqual({
		error_type: "billing_error",
		retryable: false,
		message: MODEL_SPEND_REFUSAL_MESSAGE,
	})
})
