import type { Api, Model } from "@earendil-works/pi-ai"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"
import { isKnownNonChatModel } from "./CatalogIndex.ts"
import type { CatalogIndexEntry } from "./CatalogIndex.ts"
import {
	anthropicBaseModelCandidates,
	isKnownNonChatOpenAIModel,
	lacksCatalogLimits,
	openAIBaseModelCandidates,
} from "./ModelFamilies.ts"
import { DEFAULT_SYNTHESIZED_CONTEXT_WINDOW, ownProperty } from "./Types.ts"
import type { ProviderModelDefaults, ProviderSpec, WireFormat } from "./Types.ts"

const PRIMARY_STATIC_CATALOGS = new Map<string, Readonly<Record<string, Model<Api>>>>([
	["openai", OPENAI_MODELS],
	["anthropic", ANTHROPIC_MODELS],
])

export const findPrimaryModel = (providerId: string, modelId: string): Model<Api> | undefined => {
	const table = PRIMARY_STATIC_CATALOGS.get(providerId)
	if (table === undefined) {
		return undefined
	}
	return Object.values(table).find((model) => model.id === modelId)
}

export const mergeModelDefaults = (
	base: ProviderModelDefaults | undefined,
	override: ProviderModelDefaults | undefined,
): ProviderModelDefaults => ({
	...(base?.contextWindow === undefined ? {} : { contextWindow: base.contextWindow }),
	...(override?.contextWindow === undefined ? {} : { contextWindow: override.contextWindow }),
	...(base?.maxTokens === undefined ? {} : { maxTokens: base.maxTokens }),
	...(override?.maxTokens === undefined ? {} : { maxTokens: override.maxTokens }),
	...(base?.reasoning === undefined ? {} : { reasoning: base.reasoning }),
	...(override?.reasoning === undefined ? {} : { reasoning: override.reasoning }),
	...(base?.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: base.thinkingLevelMap }),
	...(override?.thinkingLevelMap === undefined
		? {}
		: { thinkingLevelMap: override.thinkingLevelMap }),
	...(base?.input === undefined ? {} : { input: base.input }),
	...(override?.input === undefined ? {} : { input: override.input }),
	...(base?.openAICompletionsCompat === undefined
		? {}
		: { openAICompletionsCompat: base.openAICompletionsCompat }),
	...(override?.openAICompletionsCompat === undefined
		? {}
		: { openAICompletionsCompat: override.openAICompletionsCompat }),
	...(base?.openAIResponsesCompat === undefined
		? {}
		: { openAIResponsesCompat: base.openAIResponsesCompat }),
	...(override?.openAIResponsesCompat === undefined
		? {}
		: { openAIResponsesCompat: override.openAIResponsesCompat }),
	...(base?.anthropicMessagesCompat === undefined
		? {}
		: { anthropicMessagesCompat: base.anthropicMessagesCompat }),
	...(override?.anthropicMessagesCompat === undefined
		? {}
		: { anthropicMessagesCompat: override.anthropicMessagesCompat }),
})

export type ModelRoute =
	| "default"
	| "openrouter-anthropic"
	| "openrouter-completions"
	| "gateway-anthropic"
	| "gateway-openai"
	| "gateway-compat"
	| "workers-ai"
	| "vercel-ai-gateway"

export type ResolvedProviderModelPlan =
	| {
			readonly kind: "primary"
			readonly cataloged: boolean
			readonly wireModelId: string
			readonly route: ModelRoute
			readonly model: Model<Api>
			readonly isFreeVariant?: boolean
	  }
	| {
			readonly kind: "indexed"
			readonly cataloged: boolean
			readonly wireModelId: string
			readonly format: WireFormat
			readonly route: ModelRoute
			readonly entry: CatalogIndexEntry
			readonly isVariantFallback?: boolean
			readonly isFreeVariant?: boolean
	  }
	| {
			readonly kind: "synthesized"
			readonly cataloged: boolean
			readonly wireModelId: string
			readonly format: WireFormat
			readonly route: ModelRoute
			readonly contextWindow: number
			readonly defaults: ProviderModelDefaults
	  }

export const resolveDeclaredOrUnlisted = (
	spec: ProviderSpec,
	modelId: string,
	wireModelId: string,
	format: WireFormat,
	route: ModelRoute,
	minContextWindow: number,
): ResolvedProviderModelPlan | undefined => {
	const declared = ownProperty(spec.models, modelId)
	if (
		declared === undefined &&
		(spec.allowUnlistedModels === false || lacksCatalogLimits(spec.id, modelId))
	) {
		return undefined
	}
	const defaults = mergeModelDefaults(spec.modelDefaults, declared)
	const contextWindow = defaults.contextWindow ?? DEFAULT_SYNTHESIZED_CONTEXT_WINDOW
	if (contextWindow < minContextWindow) {
		return undefined
	}
	return {
		kind: "synthesized",
		cataloged: declared !== undefined,
		wireModelId,
		format,
		route,
		contextWindow,
		defaults,
	}
}

export type UpstreamPrimaryMatch =
	| { readonly matched: false }
	| {
			readonly matched: true
			readonly kind: "rejected"
	  }
	| {
			readonly matched: true
			readonly kind: "primary"
			readonly cataloged: boolean
			readonly model: Model<Api>
	  }

export const findUpstreamPrimaryOrDerived = (
	upstream: "openai" | "anthropic",
	wireId: string,
): UpstreamPrimaryMatch => {
	if (isKnownNonChatModel(upstream, wireId)) {
		return { matched: true, kind: "rejected" }
	}
	const exact = findPrimaryModel(upstream, wireId)
	if (exact !== undefined) {
		return { matched: true, kind: "primary", cataloged: true, model: exact }
	}
	if (upstream === "openai" && isKnownNonChatOpenAIModel(wireId)) {
		return { matched: true, kind: "rejected" }
	}
	const candidates =
		upstream === "openai" ? openAIBaseModelCandidates(wireId) : anthropicBaseModelCandidates(wireId)
	for (const candidate of candidates) {
		if (isKnownNonChatModel(upstream, candidate)) {
			return { matched: true, kind: "rejected" }
		}
		const baseModel = findPrimaryModel(upstream, candidate)
		if (baseModel !== undefined) {
			return { matched: true, kind: "primary", cataloged: false, model: baseModel }
		}
	}
	return { matched: false }
}

export const materializeUpstreamMatch = (
	spec: ProviderSpec,
	modelId: string,
	wireModelId: string,
	route: ModelRoute,
	minContextWindow: number,
	matched: Exclude<UpstreamPrimaryMatch, { readonly matched: false }>,
	options?: { readonly forceUnlisted?: boolean; readonly isFreeVariant?: boolean },
): ResolvedProviderModelPlan | undefined => {
	if (matched.kind === "rejected") {
		return undefined
	}
	const cataloged = matched.cataloged && options?.forceUnlisted !== true
	if (
		!cataloged &&
		spec.allowUnlistedModels === false &&
		ownProperty(spec.models, modelId) === undefined
	) {
		return undefined
	}
	return matched.model.contextWindow >= minContextWindow
		? {
				kind: "primary",
				cataloged,
				wireModelId: route === "default" && cataloged ? matched.model.id : wireModelId,
				route,
				model: matched.model,
				...(options?.isFreeVariant === true ? { isFreeVariant: true } : {}),
			}
		: undefined
}
