import { getOpenRouterCatalogEntry, isKnownNonChatModel } from "./CatalogIndex.ts"
import type { CatalogIndexEntry } from "./CatalogIndex.ts"
import {
	anthropicBaseModelCandidates,
	isFreeVariantId,
	isKnownNonChatOpenRouterModel,
	openAIBaseModelCandidates,
	stripVariantSuffix,
} from "./ModelFamilies.ts"
import {
	findUpstreamPrimaryOrDerived,
	materializeUpstreamMatch,
	resolveDeclaredOrUnlisted,
} from "./ModelPlans.ts"
import type { ModelRoute, ResolvedProviderModelPlan, UpstreamPrimaryMatch } from "./ModelPlans.ts"
import { ownProperty } from "./Types.ts"
import type { ProviderSpec, WireFormat } from "./Types.ts"

const openRouterAnthropicBaseCandidates = (modelId: string): ReadonlyArray<string> => {
	const candidates: Array<string> = []
	const add = (value: string | undefined) => {
		if (
			value !== undefined &&
			value !== modelId &&
			value.length > 0 &&
			!candidates.includes(value)
		) {
			candidates.push(value)
		}
	}
	const undated = anthropicBaseModelCandidates(modelId)[0]
	add(undated)
	add(modelId.replace(/-(\d+)-(\d+)$/, "-$1.$2"))
	if (undated !== undefined) {
		add(undated.replace(/-(\d+)-(\d+)$/, "-$1.$2"))
	}
	return candidates
}

const findOpenRouterCatalogBaseEntry = (
	openRouterId: string,
	baseId: string,
	requireAnthropicMessages = false,
): CatalogIndexEntry | undefined => {
	const matches = (entry: CatalogIndexEntry | undefined): CatalogIndexEntry | undefined =>
		entry !== undefined && (!requireAnthropicMessages || entry.api === "anthropic-messages")
			? entry
			: undefined
	if (baseId !== openRouterId) {
		const exactBase = matches(getOpenRouterCatalogEntry(baseId))
		if (exactBase !== undefined) {
			return exactBase
		}
	}
	if (baseId.startsWith("anthropic/") || baseId.startsWith("~anthropic/")) {
		for (const candidate of openRouterAnthropicBaseCandidates(baseId)) {
			const entry = matches(getOpenRouterCatalogEntry(candidate))
			if (entry !== undefined) {
				return entry
			}
		}
	}
	if (baseId.startsWith("openai/")) {
		for (const candidate of openAIBaseModelCandidates(baseId.slice("openai/".length))) {
			const entry = matches(getOpenRouterCatalogEntry(`openai/${candidate}`))
			if (entry !== undefined) {
				return entry
			}
		}
	}
	return undefined
}

const findOpenRouterUpstreamPrimary = (baseId: string): UpstreamPrimaryMatch => {
	if (baseId.startsWith("anthropic/") || baseId.startsWith("~anthropic/")) {
		return findUpstreamPrimaryOrDerived(
			"anthropic",
			baseId.replace(/^~?anthropic\//, "").replaceAll(".", "-"),
		)
	}
	if (baseId.startsWith("openai/")) {
		return findUpstreamPrimaryOrDerived("openai", baseId.slice("openai/".length))
	}
	return { matched: false }
}

export const resolveOpenRouterTargetPlan = (
	spec: ProviderSpec,
	lookupModelId: string,
	openRouterId: string,
	minContextWindow: number,
	mode: "direct" | "gateway",
): ResolvedProviderModelPlan | undefined => {
	if (openRouterId.length === 0 || isKnownNonChatModel("openrouter", openRouterId)) {
		return undefined
	}

	const exact = getOpenRouterCatalogEntry(openRouterId)
	if (exact !== undefined) {
		if (exact.contextWindow < minContextWindow) {
			return undefined
		}
		if (mode === "gateway") {
			return {
				kind: "indexed",
				cataloged: true,
				wireModelId: lookupModelId,
				format: "openai-completions",
				route: "gateway-compat",
				entry: exact,
			}
		}
		return {
			kind: "indexed",
			cataloged: true,
			wireModelId: openRouterId,
			format: exact.api,
			route: exact.api === "anthropic-messages" ? "openrouter-anthropic" : "openrouter-completions",
			entry: exact,
		}
	}

	const baseId = stripVariantSuffix(openRouterId)
	if (baseId !== openRouterId && isKnownNonChatModel("openrouter", baseId)) {
		return undefined
	}
	if (isKnownNonChatOpenRouterModel(baseId)) {
		return undefined
	}

	// Variant suffixes (e.g. :free, :nitro, :batch) always travel on OpenRouter's
	// OpenAI-compatible route because OpenRouter's Anthropic Messages route rejects variants.
	const isDirectAnthropicRoute =
		mode === "direct" &&
		baseId === openRouterId &&
		(openRouterId.startsWith("anthropic/claude-") || openRouterId.startsWith("~anthropic/claude-"))
	const format: WireFormat = isDirectAnthropicRoute ? "anthropic-messages" : "openai-completions"
	const route: ModelRoute =
		mode === "gateway"
			? "gateway-compat"
			: isDirectAnthropicRoute
				? "openrouter-anthropic"
				: "openrouter-completions"

	// Prefer OpenRouter's own indexed base entry across native, variant, and Gateway routes
	// before falling back to upstream vendor catalogs so context limits and capabilities stay
	// consistent regardless of how the OpenRouter request is routed.
	const baseEntry = findOpenRouterCatalogBaseEntry(openRouterId, baseId, isDirectAnthropicRoute)
	if (baseEntry !== undefined) {
		if (
			spec.allowUnlistedModels === false &&
			ownProperty(spec.models, lookupModelId) === undefined
		) {
			return undefined
		}
		if (baseEntry.contextWindow < minContextWindow) {
			return undefined
		}
		return {
			kind: "indexed",
			cataloged: false,
			wireModelId: lookupModelId,
			format,
			route,
			entry: baseEntry,
			...(mode === "direct" && baseId !== openRouterId ? { isVariantFallback: true } : {}),
			...(isFreeVariantId(openRouterId) ? { isFreeVariant: true } : {}),
		}
	}

	const upstream = findOpenRouterUpstreamPrimary(baseId)
	if (upstream.matched) {
		return materializeUpstreamMatch(
			spec,
			lookupModelId,
			lookupModelId,
			route,
			minContextWindow,
			upstream,
			{
				forceUnlisted: true,
				...(isFreeVariantId(openRouterId) ? { isFreeVariant: true } : {}),
			},
		)
	}

	return resolveDeclaredOrUnlisted(
		spec,
		lookupModelId,
		lookupModelId,
		format,
		route,
		minContextWindow,
	)
}

export const resolveOpenRouterModelPlan = (
	spec: ProviderSpec,
	modelId: string,
	minContextWindow: number,
): ResolvedProviderModelPlan | undefined =>
	resolveOpenRouterTargetPlan(spec, modelId, modelId, minContextWindow, "direct")
