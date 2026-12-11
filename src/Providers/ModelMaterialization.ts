import type {
	AnthropicMessagesCompat,
	Api,
	Model,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
} from "@earendil-works/pi-ai"
import { hasApi } from "@earendil-works/pi-ai/models"
import {
	ZERO_COST,
	getIndexedOpenAICompletionsCompat,
	hydrateIndexedModel,
} from "./CatalogCapabilities.ts"
import { resolveProviderModelPlan, stripVariantSuffix } from "./ModelResolution.ts"
import type { ResolvedProviderModelPlan } from "./ModelResolution.ts"
import { assertRuntimeProviderSpec, resolveRouteBaseUrl } from "./RuntimeEndpoints.ts"
import { DEFAULT_MIN_CONTEXT_WINDOW, DEFAULT_SYNTHESIZED_MAX_TOKENS } from "./Types.ts"
import type { ProviderRuntimeConfig, ProviderSpec, WireFormat } from "./Types.ts"

export const isWireFormatModel = (model: Model<Api>): model is Model<WireFormat> =>
	hasApi(model, "anthropic-messages") ||
	hasApi(model, "openai-responses") ||
	hasApi(model, "openai-completions")

const GATEWAY_COMPAT_DEFAULTS: OpenAICompletionsCompat = {
	supportsStore: false,
	supportsReasoningEffort: true,
	maxTokensField: "max_tokens",
	supportsLongCacheRetention: false,
	sendSessionAffinityHeaders: true,
}

const VERCEL_AI_GATEWAY_COMPAT_DEFAULTS: OpenAICompletionsCompat = {
	thinkingFormat: "openrouter",
	supportsStore: false,
	maxTokensField: "max_tokens",
	supportsLongCacheRetention: false,
	sendSessionAffinityHeaders: true,
}

/**
 * Applies Cloudflare AI Gateway `/compat` request overrides while preserving
 * downstream model-intrinsic conversation/replay requirements (such as
 * `requiresReasoningContentOnAssistantMessages` on DeepSeek models).
 */
export const mergeGatewayCompat = (
	baseCompat: OpenAICompletionsCompat | undefined,
): OpenAICompletionsCompat => {
	if (baseCompat === undefined) {
		return GATEWAY_COMPAT_DEFAULTS
	}
	const {
		cacheControlFormat: _dropCacheControl,
		openRouterRouting: _dropOpenRouterRouting,
		sessionAffinityFormat: _dropSessionAffinity,
		thinkingFormat,
		...preservedModelCompat
	} = baseCompat
	return {
		...preservedModelCompat,
		...(thinkingFormat !== undefined && thinkingFormat !== "openrouter" ? { thinkingFormat } : {}),
		...GATEWAY_COMPAT_DEFAULTS,
	}
}

const WORKERS_AI_COMPAT_DEFAULTS: OpenAICompletionsCompat = {
	supportsStore: false,
	supportsStrictMode: true,
	supportsLongCacheRetention: false,
	sendSessionAffinityHeaders: true,
}

const openRouterCompletionsCompat = (modelId: string): OpenAICompletionsCompat => {
	const baseId = stripVariantSuffix(modelId)
	return {
		thinkingFormat: "openrouter",
		supportsStrictMode: true,
		sendSessionAffinityHeaders: true,
		...(baseId.startsWith("anthropic/") ? { cacheControlFormat: "anthropic" } : {}),
	}
}

const buildSynthesizedModel = (
	format: WireFormat,
	common: {
		readonly id: string
		readonly name: string
		readonly provider: string
		readonly baseUrl: string
		readonly reasoning: boolean
		readonly input: Array<"text" | "image">
		readonly contextWindow: number
		readonly maxTokens: number
		readonly cost?: Model<WireFormat>["cost"]
		readonly thinkingLevelMap?: NonNullable<Model<WireFormat>["thinkingLevelMap"]>
		readonly inputLimits?: NonNullable<Model<WireFormat>["inputLimits"]>
	},
	compat?: {
		readonly anthropic?: AnthropicMessagesCompat
		readonly openaiResponses?: OpenAIResponsesCompat
		readonly openaiCompletions?: OpenAICompletionsCompat
	},
): Model<WireFormat> => {
	const base = {
		...common,
		cost: common.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}
	switch (format) {
		case "anthropic-messages":
			return {
				...base,
				api: "anthropic-messages",
				...(compat?.anthropic === undefined ? {} : { compat: compat.anthropic }),
			}
		case "openai-responses":
			return {
				...base,
				api: "openai-responses",
				...(compat?.openaiResponses === undefined ? {} : { compat: compat.openaiResponses }),
			}
		case "openai-completions":
			return {
				...base,
				api: "openai-completions",
				...(compat?.openaiCompletions === undefined ? {} : { compat: compat.openaiCompletions }),
			}
	}
}

const sanitizeProxyAnthropicCompat = (
	compat: AnthropicMessagesCompat | undefined,
	route: "openrouter-anthropic" | "gateway-anthropic",
): AnthropicMessagesCompat | undefined => {
	// Never propagate direct-Anthropic-only endpoint betas (such as mid-convo tool changes,
	// mid-convo system messages, strict tools, or direct fallback models) onto proxy routes.
	const next: AnthropicMessagesCompat = {
		...(route === "gateway-anthropic" ? { sendSessionAffinityHeaders: true } : {}),
		...(compat?.forceAdaptiveThinking === undefined
			? {}
			: { forceAdaptiveThinking: compat.forceAdaptiveThinking }),
		...(compat?.supportsTemperature === undefined
			? {}
			: { supportsTemperature: compat.supportsTemperature }),
		...(route === "openrouter-anthropic" && compat?.supportsMidConvoEffort !== undefined
			? { supportsMidConvoEffort: compat.supportsMidConvoEffort }
			: {}),
	}
	return Object.keys(next).length > 0 ? next : undefined
}

const sanitizeGatewayOpenAIResponsesCompat = (
	compat: OpenAIResponsesCompat | undefined,
): OpenAIResponsesCompat => ({
	supportsStrictMode: true,
	...(compat?.supportsOpenAIGrammarTools === undefined
		? {}
		: { supportsOpenAIGrammarTools: compat.supportsOpenAIGrammarTools }),
})

export const materializeModelPlan = (
	spec: ProviderSpec,
	plan: ResolvedProviderModelPlan,
	baseUrl: string,
): Model<WireFormat> | undefined => {
	if (plan.kind === "indexed") {
		const freeCostOverride = plan.isFreeVariant === true ? { costOverride: ZERO_COST } : {}
		if (plan.route === "openrouter-completions") {
			const needsOpenRouterCompat =
				plan.isVariantFallback === true && plan.entry.api !== "openai-completions"
			return hydrateIndexedModel(plan.entry, {
				provider: spec.id,
				id: plan.wireModelId,
				baseUrl,
				formatOverride: "openai-completions",
				...freeCostOverride,
				...(needsOpenRouterCompat
					? { openAICompletionsCompatOverride: openRouterCompletionsCompat(plan.wireModelId) }
					: {}),
			})
		}
		if (plan.route === "gateway-compat") {
			// Apply Gateway /compat request settings (including reasoning_effort forwarding)
			// while preserving downstream model replay requirements.
			const baseCompat =
				plan.entry.api === "openai-completions"
					? getIndexedOpenAICompletionsCompat(plan.entry.compatIndex)
					: undefined
			return hydrateIndexedModel(plan.entry, {
				provider: spec.id,
				id: plan.wireModelId,
				baseUrl,
				formatOverride: "openai-completions",
				...freeCostOverride,
				openAICompletionsCompatOverride: mergeGatewayCompat(baseCompat),
			})
		}
		return hydrateIndexedModel(plan.entry, {
			provider: spec.id,
			id: plan.wireModelId,
			baseUrl,
			formatOverride: plan.format,
			...freeCostOverride,
		})
	}

	if (plan.kind === "primary") {
		const primary = plan.model
		if (plan.route === "default") {
			if (!isWireFormatModel(primary)) {
				return undefined
			}
			if (plan.wireModelId === primary.id && baseUrl === primary.baseUrl) {
				return primary
			}
			return {
				...primary,
				id: plan.wireModelId,
				name: plan.wireModelId === primary.id ? primary.name : plan.wireModelId,
				baseUrl,
			}
		}
		const targetFormat: WireFormat =
			plan.route === "openrouter-anthropic" || plan.route === "gateway-anthropic"
				? "anthropic-messages"
				: plan.route === "gateway-openai"
					? "openai-responses"
					: "openai-completions"
		const primaryAnthropicCompat = hasApi(primary, "anthropic-messages")
			? primary.compat
			: undefined
		const anthropicCompat: AnthropicMessagesCompat | undefined =
			plan.route === "openrouter-anthropic" || plan.route === "gateway-anthropic"
				? sanitizeProxyAnthropicCompat(primaryAnthropicCompat, plan.route)
				: undefined
		const primaryOpenAIResponsesCompat = hasApi(primary, "openai-responses")
			? primary.compat
			: undefined
		const openAIResponsesCompat: OpenAIResponsesCompat | undefined =
			plan.route === "gateway-openai"
				? sanitizeGatewayOpenAIResponsesCompat(primaryOpenAIResponsesCompat)
				: undefined
		const openAICompletionsCompat: OpenAICompletionsCompat | undefined =
			plan.route === "openrouter-completions"
				? openRouterCompletionsCompat(plan.wireModelId)
				: plan.route === "gateway-compat"
					? GATEWAY_COMPAT_DEFAULTS
					: plan.route === "vercel-ai-gateway"
						? VERCEL_AI_GATEWAY_COMPAT_DEFAULTS
						: undefined
		return buildSynthesizedModel(
			targetFormat,
			{
				id: plan.wireModelId,
				name: plan.wireModelId === primary.id ? primary.name : plan.wireModelId,
				provider: spec.id,
				baseUrl,
				reasoning: primary.reasoning,
				input: [...primary.input],
				contextWindow: primary.contextWindow,
				maxTokens: primary.maxTokens,
				cost: plan.isFreeVariant === true ? ZERO_COST : primary.cost,
				...(primary.thinkingLevelMap === undefined
					? {}
					: { thinkingLevelMap: primary.thinkingLevelMap }),
				...(primary.inputLimits === undefined ? {} : { inputLimits: primary.inputLimits }),
			},
			{
				...(anthropicCompat === undefined ? {} : { anthropic: anthropicCompat }),
				...(openAIResponsesCompat === undefined ? {} : { openaiResponses: openAIResponsesCompat }),
				...(openAICompletionsCompat === undefined
					? {}
					: { openaiCompletions: openAICompletionsCompat }),
			},
		)
	}

	const maxTokens = Math.min(
		plan.defaults.maxTokens ?? DEFAULT_SYNTHESIZED_MAX_TOKENS,
		plan.contextWindow,
	)
	const reasoning = plan.defaults.reasoning ?? false
	const thinkingLevelMap = plan.defaults.thinkingLevelMap ?? (reasoning ? { off: null } : undefined)
	const input: Array<"text" | "image"> =
		plan.defaults.input === undefined ? ["text", "image"] : [...plan.defaults.input]

	const anthropicCompat: AnthropicMessagesCompat | undefined =
		plan.route === "gateway-anthropic"
			? { sendSessionAffinityHeaders: true, ...plan.defaults.anthropicMessagesCompat }
			: plan.defaults.anthropicMessagesCompat
	const openAIResponsesCompat: OpenAIResponsesCompat | undefined =
		plan.route === "gateway-openai"
			? { supportsStrictMode: true, ...plan.defaults.openAIResponsesCompat }
			: plan.defaults.openAIResponsesCompat
	const openAICompletionsCompat: OpenAICompletionsCompat | undefined =
		plan.route === "openrouter-completions"
			? {
					...openRouterCompletionsCompat(plan.wireModelId),
					...plan.defaults.openAICompletionsCompat,
				}
			: plan.route === "gateway-compat"
				? { ...GATEWAY_COMPAT_DEFAULTS, ...plan.defaults.openAICompletionsCompat }
				: plan.route === "workers-ai"
					? { ...WORKERS_AI_COMPAT_DEFAULTS, ...plan.defaults.openAICompletionsCompat }
					: plan.route === "vercel-ai-gateway"
						? { ...VERCEL_AI_GATEWAY_COMPAT_DEFAULTS, ...plan.defaults.openAICompletionsCompat }
						: plan.defaults.openAICompletionsCompat

	return buildSynthesizedModel(
		plan.format,
		{
			id: plan.wireModelId,
			name: plan.wireModelId,
			provider: spec.id,
			baseUrl,
			reasoning,
			input,
			contextWindow: plan.contextWindow,
			maxTokens,
			...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
		},
		{
			...(anthropicCompat === undefined ? {} : { anthropic: anthropicCompat }),
			...(openAIResponsesCompat === undefined ? {} : { openaiResponses: openAIResponsesCompat }),
			...(openAICompletionsCompat === undefined
				? {}
				: { openaiCompletions: openAICompletionsCompat }),
		},
	)
}

/**
 * Resolves and materializes a valid `Model<WireFormat>` for `spec` and `modelId`
 * using the same `resolveProviderModelPlan` engine as `resolveModelSpecifier`.
 */
export const synthesizeProviderModel = (
	spec: ProviderSpec,
	modelId: string,
	config: ProviderRuntimeConfig,
): Model<WireFormat> | undefined => {
	assertRuntimeProviderSpec(spec)
	const minContextWindow = config.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	const plan = resolveProviderModelPlan(spec, modelId, minContextWindow)
	if (plan === undefined) {
		return undefined
	}
	const baseUrl = resolveRouteBaseUrl(spec, plan.route, config)
	return materializeModelPlan(spec, plan, baseUrl)
}
