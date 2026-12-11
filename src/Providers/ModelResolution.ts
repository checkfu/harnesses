import { isKnownNonChatModel } from "./CatalogIndex.ts"
import { resolveCloudflareGatewayModelPlan } from "./CloudflareGatewayModelResolution.ts"
import {
	isFreeVariantId,
	isKnownOpenAIResponsesUnsupportedModel,
	isValidModelId,
	stripVariantSuffix,
} from "./ModelFamilies.ts"
import {
	findUpstreamPrimaryOrDerived,
	materializeUpstreamMatch,
	resolveDeclaredOrUnlisted,
} from "./ModelPlans.ts"
import type { ModelRoute, ResolvedProviderModelPlan } from "./ModelPlans.ts"
import { resolveOpenRouterModelPlan } from "./OpenRouterModelResolution.ts"
import { DEFAULT_MIN_CONTEXT_WINDOW, isWireFormat } from "./Types.ts"
import type { ProviderSpec, WireFormat } from "./Types.ts"
import { resolveCloudflareWorkersAiModelPlan } from "./WorkersAiModelResolution.ts"

export { isFreeVariantId, isValidModelId, stripVariantSuffix }
export type { ModelRoute, ResolvedProviderModelPlan }

const resolvedPlanWireFormat = (plan: ResolvedProviderModelPlan): WireFormat | undefined => {
	if (plan.kind === "indexed" || plan.kind === "synthesized") {
		return plan.format
	}
	if (plan.route === "default") {
		return isWireFormat(plan.model.api) ? plan.model.api : undefined
	}
	if (plan.route === "openrouter-anthropic" || plan.route === "gateway-anthropic") {
		return "anthropic-messages"
	}
	if (plan.route === "gateway-openai") {
		return "openai-responses"
	}
	return "openai-completions"
}

const VERCEL_AI_GATEWAY_ORIGIN = "https://ai-gateway.vercel.sh"

const isVercelAiGatewaySpec = (spec: ProviderSpec): boolean => {
	if (spec.id === "vercel-ai-gateway") {
		return true
	}
	if (spec.baseUrl === undefined) {
		return false
	}
	try {
		return new URL(spec.baseUrl).origin === VERCEL_AI_GATEWAY_ORIGIN
	} catch {
		return false
	}
}

const resolveUncheckedProviderModelPlan = (
	spec: ProviderSpec,
	modelId: string,
	minContextWindow: number,
): ResolvedProviderModelPlan | undefined => {
	if (spec.id === "openrouter") {
		return resolveOpenRouterModelPlan(spec, modelId, minContextWindow)
	}
	if (spec.id === "cloudflare-ai-gateway") {
		return resolveCloudflareGatewayModelPlan(spec, modelId, minContextWindow)
	}
	if (spec.id === "cloudflare-workers-ai") {
		return resolveCloudflareWorkersAiModelPlan(spec, modelId, minContextWindow)
	}
	if (spec.id === "openai" || spec.id === "anthropic") {
		if (
			spec.id === "openai" &&
			spec.defaultFormat === "openai-responses" &&
			isKnownOpenAIResponsesUnsupportedModel(modelId)
		) {
			return undefined
		}
		const matched = findUpstreamPrimaryOrDerived(spec.id, modelId)
		if (matched.matched) {
			return materializeUpstreamMatch(spec, modelId, modelId, "default", minContextWindow, matched)
		}
	} else if (isKnownNonChatModel(spec.id, modelId)) {
		return undefined
	}
	const defaultRoute: ModelRoute =
		spec.auth.kind === "cloudflare_ai_gateway"
			? spec.defaultFormat === "anthropic-messages"
				? "gateway-anthropic"
				: spec.defaultFormat === "openai-responses"
					? "gateway-openai"
					: "gateway-compat"
			: spec.auth.kind === "cloudflare_workers_ai"
				? "workers-ai"
				: isVercelAiGatewaySpec(spec) && spec.defaultFormat === "openai-completions"
					? "vercel-ai-gateway"
					: "default"
	return resolveDeclaredOrUnlisted(
		spec,
		modelId,
		modelId,
		spec.defaultFormat,
		defaultRoute,
		minContextWindow,
	)
}

export const resolveProviderModelPlan = (
	spec: ProviderSpec,
	modelId: string,
	minContextWindow = DEFAULT_MIN_CONTEXT_WINDOW,
): ResolvedProviderModelPlan | undefined => {
	if (
		!isValidModelId(modelId) ||
		!isWireFormat(spec.defaultFormat) ||
		!spec.formats.includes(spec.defaultFormat)
	) {
		return undefined
	}
	const plan = resolveUncheckedProviderModelPlan(spec, modelId, minContextWindow)
	if (plan === undefined) {
		return undefined
	}
	const planFormat = resolvedPlanWireFormat(plan)
	if (planFormat === undefined || !spec.formats.includes(planFormat)) {
		return undefined
	}
	if (
		spec.id === "openai" &&
		planFormat === "openai-responses" &&
		isKnownOpenAIResponsesUnsupportedModel(modelId)
	) {
		return undefined
	}
	return plan
}

export const resolveProviderDispatchPlan = (
	spec: ProviderSpec,
	modelId: string,
	wireFormat: WireFormat,
	minContextWindow?: number,
): ResolvedProviderModelPlan | undefined => {
	if (!spec.formats.includes(wireFormat)) {
		return undefined
	}
	const plan = resolveProviderModelPlan(spec, modelId, minContextWindow)
	if (plan === undefined) {
		return undefined
	}
	if (spec.id === "openrouter") {
		// Variants require an OpenAI-compatible route. Unsuffixed routed models can use Messages.
		return wireFormat === "anthropic-messages" &&
			stripVariantSuffix(plan.wireModelId) !== plan.wireModelId
			? undefined
			: plan
	}
	if (spec.auth.kind === "cloudflare_ai_gateway" && wireFormat === "openai-completions") {
		return plan
	}
	// This also constrains Cloudflare's AI binding to the provider-native model family.
	return resolvedPlanWireFormat(plan) === wireFormat ? plan : undefined
}
