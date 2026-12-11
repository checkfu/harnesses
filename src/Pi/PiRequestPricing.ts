import * as BigDecimal from "effect/BigDecimal"
import type { ModelRequestCost } from "../Protocol/ProtocolSchemas.ts"
import type { ModelPriceEvidence } from "../Providers/Runtime.ts"
import { MAX_QUERY_INTEGER } from "../Protocol/Limits.ts"
import type { ModelPricingSnapshot } from "../Protocol/Pricing.ts"
import type { Api, Model, Usage } from "@earendil-works/pi-ai"

const validPrice = (value: number) => Number.isFinite(value) && value >= 0

const rate = (cost: Model<Api>["cost"]) => ({
	input: cost.input,
	output: cost.output,
	cache_read: cost.cacheRead,
	cache_write: cost.cacheWrite,
})

// Copy every rate before dispatch. Never retain a mutable catalog/model object
// or recalculate an old request using the catalog available when it is read.
export const snapshotRequestPricing = (
	model: Model<Api>,
	evidence: ModelPriceEvidence,
): ModelPricingSnapshot => {
	if (evidence.type === "unknown") {
		return evidence
	}

	const prices = {
		type: "catalog" as const,
		currency: "USD" as const,
		source: evidence.source,
		per_million_tokens: rate(model.cost),
		tiers: (model.cost.tiers ?? []).map((tier) => ({
			input_tokens_above: tier.inputTokensAbove,
			...rate(tier),
		})),
		image_output_per_million_tokens: model.cost.imageOutput ?? null,
		long_cache_write_input_multiplier: 2,
	}
	const values = [
		...Object.values(prices.per_million_tokens),
		...prices.tiers.flatMap(({ input_tokens_above: _, ...rates }) => Object.values(rates)),
		...(prices.image_output_per_million_tokens === null
			? []
			: [prices.image_output_per_million_tokens]),
	]
	if (
		prices.tiers.length > 32 ||
		prices.tiers.some(
			(tier) => !Number.isSafeInteger(tier.input_tokens_above) || tier.input_tokens_above < 0,
		) ||
		!values.every(validPrice) ||
		(!evidence.explicitlyFree && values.every((value) => value === 0))
	) {
		return { type: "unknown", reason: "price_unavailable" }
	}
	return prices
}

const maxCost = BigDecimal.fromNumberUnsafe(MAX_QUERY_INTEGER)
const microPerDollar = BigDecimal.fromBigInt(1_000_000n)

const microUsd = (value: BigDecimal.BigDecimal): number | null => {
	const rounded = BigDecimal.ceil(value)
	return BigDecimal.isGreaterThan(rounded, maxCost) ? null : BigDecimal.toNumberUnsafe(rounded)
}

export const providerReportedCost = (reported: number): ModelRequestCost => {
	const amount = validPrice(reported)
		? microUsd(BigDecimal.multiply(BigDecimal.fromNumberUnsafe(reported), microPerDollar))
		: null
	return amount === null
		? { type: "unknown", micro_usd: null }
		: { type: "provider_reported", micro_usd: amount }
}

export const requestCost = (
	pricing: ModelPricingSnapshot,
	usage: Usage | null,
): ModelRequestCost => {
	const unknown = { type: "unknown", micro_usd: null } as const
	if (usage === null) {
		return unknown
	}
	if (usage.cost.totalFromProvider === true) {
		return providerReportedCost(usage.cost.total)
	}
	if (pricing.type === "unknown") {
		return unknown
	}
	const counts = [
		usage.input,
		usage.output,
		usage.cacheRead,
		usage.cacheWrite,
		usage.cacheWrite1h ?? 0,
		usage.imageOutput ?? 0,
	]
	if (
		!counts.every((value) => Number.isSafeInteger(value) && value >= 0) ||
		(usage.cacheWrite1h ?? 0) > usage.cacheWrite ||
		(usage.imageOutput ?? 0) > usage.output
	) {
		return unknown
	}
	const input = usage.input + usage.cacheRead + usage.cacheWrite
	let rates = pricing.per_million_tokens
	let threshold = -1
	for (const tier of pricing.tiers) {
		if (input > tier.input_tokens_above && tier.input_tokens_above > threshold) {
			rates = tier
			threshold = tier.input_tokens_above
		}
	}
	const longWrite = usage.cacheWrite1h ?? 0
	const imageTokens =
		pricing.image_output_per_million_tokens === null ? 0 : (usage.imageOutput ?? usage.output)
	const factors = [
		[rates.input, usage.input],
		[rates.output, usage.output - imageTokens],
		[pricing.image_output_per_million_tokens ?? 0, imageTokens],
		[rates.cache_read, usage.cacheRead],
		[rates.cache_write, usage.cacheWrite - longWrite],
		[rates.input, pricing.long_cache_write_input_multiplier, longWrite],
	]
	if (!factors.every((term) => term.every(validPrice))) {
		return unknown
	}
	const amount = microUsd(
		BigDecimal.sumAll(
			factors.map((term) => BigDecimal.multiplyAll(term.map(BigDecimal.fromNumberUnsafe))),
		),
	)
	return amount === null ? unknown : { type: "catalog_estimate", micro_usd: amount }
}
