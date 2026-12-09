import { getCloudflareAiGatewayCatalogEntry, isKnownNonChatModel } from "./CatalogIndex.ts"
import {
	anthropicBaseModelCandidates,
	isKnownNonChatOpenAIModel,
	isKnownOpenAIResponsesUnsupportedModel,
	openAIBaseModelCandidates,
} from "./ModelFamilies.ts"
import { findPrimaryModel, resolveDeclaredOrUnlisted } from "./ModelPlans.ts"
import type { ModelRoute, ResolvedProviderModelPlan } from "./ModelPlans.ts"
import { resolveOpenRouterTargetPlan } from "./OpenRouterModelResolution.ts"
import { ownProperty } from "./Types.ts"
import type { ProviderSpec, WireFormat } from "./Types.ts"
import { resolveGatewayWorkersAiModelPlan } from "./WorkersAiModelResolution.ts"

const isGatewayAnthropicModelId = (modelId: string): boolean =>
	!modelId.includes("/") && modelId.startsWith("claude-")

const isGatewayOpenAIModelId = (modelId: string): boolean =>
	!modelId.includes("/") &&
	(modelId.startsWith("gpt-") ||
		modelId.startsWith("chatgpt-") ||
		modelId.startsWith("o1") ||
		modelId.startsWith("o3") ||
		modelId.startsWith("o4"))

const isValidNativeGatewayTarget = (target: string): boolean =>
	target.length > 0 && !target.includes("/")

const isProviderQualifiedGatewayCompatTarget = (modelId: string): boolean => {
	const slashIndex = modelId.indexOf("/")
	return slashIndex > 0 && slashIndex < modelId.length - 1 && modelId[slashIndex + 1] !== "/"
}

type GatewayDerivedBaseLookup =
	| { readonly matched: false }
	| { readonly matched: true; readonly plan: ResolvedProviderModelPlan | undefined }

const resolveGatewayDerivedBase = (
	spec: ProviderSpec,
	modelId: string,
	wireId: string,
	upstream: "openai" | "anthropic",
	minContextWindow: number,
): GatewayDerivedBaseLookup => {
	const candidates =
		upstream === "openai" ? openAIBaseModelCandidates(wireId) : anthropicBaseModelCandidates(wireId)
	const expectedApi: WireFormat = upstream === "openai" ? "openai-responses" : "anthropic-messages"
	const route: ModelRoute = upstream === "openai" ? "gateway-openai" : "gateway-anthropic"

	for (const baseCandidate of candidates) {
		if (
			isKnownNonChatModel(upstream, baseCandidate) ||
			isKnownNonChatModel("cloudflare-ai-gateway", baseCandidate)
		) {
			return { matched: true, plan: undefined }
		}
		const gatewayBase = getCloudflareAiGatewayCatalogEntry(baseCandidate)
		if (gatewayBase !== undefined && gatewayBase.api === expectedApi) {
			if (spec.allowUnlistedModels === false && ownProperty(spec.models, modelId) === undefined) {
				return { matched: true, plan: undefined }
			}
			return {
				matched: true,
				plan:
					gatewayBase.contextWindow >= minContextWindow
						? {
								kind: "indexed",
								cataloged: false,
								wireModelId: wireId,
								format: expectedApi,
								route,
								entry: gatewayBase,
							}
						: undefined,
			}
		}
		const primaryBase = findPrimaryModel(upstream, baseCandidate)
		if (primaryBase !== undefined) {
			if (spec.allowUnlistedModels === false && ownProperty(spec.models, modelId) === undefined) {
				return { matched: true, plan: undefined }
			}
			return {
				matched: true,
				plan:
					primaryBase.contextWindow >= minContextWindow
						? {
								kind: "primary",
								cataloged: false,
								wireModelId: wireId,
								route,
								model: primaryBase,
							}
						: undefined,
			}
		}
	}
	return { matched: false }
}

export const resolveCloudflareGatewayModelPlan = (
	spec: ProviderSpec,
	modelId: string,
	minContextWindow: number,
): ResolvedProviderModelPlan | undefined => {
	if (modelId.endsWith("/")) {
		return undefined
	}

	// 1. Explicit native Anthropic Messages route (`anthropic/<wireId>`)
	if (modelId.startsWith("anthropic/")) {
		const wireId = modelId.slice("anthropic/".length)
		if (
			!isValidNativeGatewayTarget(wireId) ||
			isKnownNonChatModel("anthropic", wireId) ||
			isKnownNonChatModel("cloudflare-ai-gateway", wireId)
		) {
			return undefined
		}
		const gatewayEntry = getCloudflareAiGatewayCatalogEntry(wireId)
		if (gatewayEntry !== undefined && gatewayEntry.api === "anthropic-messages") {
			return gatewayEntry.contextWindow >= minContextWindow
				? {
						kind: "indexed",
						cataloged: true,
						wireModelId: wireId,
						format: "anthropic-messages",
						route: "gateway-anthropic",
						entry: gatewayEntry,
					}
				: undefined
		}
		const primary = findPrimaryModel("anthropic", wireId)
		if (primary !== undefined) {
			return primary.contextWindow >= minContextWindow
				? {
						kind: "primary",
						cataloged: true,
						wireModelId: wireId,
						route: "gateway-anthropic",
						model: primary,
					}
				: undefined
		}
		const derivedAnthropic = resolveGatewayDerivedBase(
			spec,
			modelId,
			wireId,
			"anthropic",
			minContextWindow,
		)
		if (derivedAnthropic.matched) {
			return derivedAnthropic.plan
		}
		return resolveDeclaredOrUnlisted(
			spec,
			modelId,
			wireId,
			"anthropic-messages",
			"gateway-anthropic",
			minContextWindow,
		)
	}

	// 2. Explicit native OpenAI Responses route (`openai/<wireId>`, including fine-tunes & dated snapshots)
	if (modelId.startsWith("openai/")) {
		const wireId = modelId.slice("openai/".length)
		if (
			!isValidNativeGatewayTarget(wireId) ||
			isKnownNonChatModel("openai", wireId) ||
			isKnownNonChatModel("cloudflare-ai-gateway", wireId)
		) {
			return undefined
		}
		const gatewayEntry = getCloudflareAiGatewayCatalogEntry(wireId)
		if (gatewayEntry !== undefined && gatewayEntry.api === "openai-responses") {
			return gatewayEntry.contextWindow >= minContextWindow
				? {
						kind: "indexed",
						cataloged: true,
						wireModelId: wireId,
						format: "openai-responses",
						route: "gateway-openai",
						entry: gatewayEntry,
					}
				: undefined
		}
		const primary = findPrimaryModel("openai", wireId)
		if (primary !== undefined) {
			return primary.contextWindow >= minContextWindow
				? {
						kind: "primary",
						cataloged: true,
						wireModelId: wireId,
						route: "gateway-openai",
						model: primary,
					}
				: undefined
		}
		if (isKnownNonChatOpenAIModel(wireId) || isKnownOpenAIResponsesUnsupportedModel(wireId)) {
			return undefined
		}
		const derivedOpenAI = resolveGatewayDerivedBase(
			spec,
			modelId,
			wireId,
			"openai",
			minContextWindow,
		)
		if (derivedOpenAI.matched) {
			return derivedOpenAI.plan
		}
		return resolveDeclaredOrUnlisted(
			spec,
			modelId,
			wireId,
			"openai-responses",
			"gateway-openai",
			minContextWindow,
		)
	}

	if (isKnownNonChatModel("cloudflare-ai-gateway", modelId)) {
		return undefined
	}

	// 3. Direct Cloudflare AI Gateway catalog match (covers bare native models and `workers-ai/@cf/...`)
	const gatewayEntry = getCloudflareAiGatewayCatalogEntry(modelId)
	if (gatewayEntry !== undefined) {
		if (gatewayEntry.contextWindow < minContextWindow) {
			return undefined
		}
		const route: ModelRoute =
			gatewayEntry.api === "anthropic-messages"
				? "gateway-anthropic"
				: gatewayEntry.api === "openai-responses"
					? "gateway-openai"
					: "gateway-compat"
		return {
			kind: "indexed",
			cataloged: true,
			wireModelId: modelId,
			format: gatewayEntry.api,
			route,
			entry: gatewayEntry,
		}
	}

	// 4. Bare native Anthropic / OpenAI fallback when not in Gateway's own catalog
	if (!modelId.includes("/")) {
		if (
			isKnownNonChatModel("openai", modelId) ||
			isKnownNonChatModel("anthropic", modelId) ||
			isKnownNonChatOpenAIModel(modelId) ||
			isKnownOpenAIResponsesUnsupportedModel(modelId)
		) {
			return undefined
		}
		const anthropicPrimary = findPrimaryModel("anthropic", modelId)
		if (anthropicPrimary !== undefined) {
			return anthropicPrimary.contextWindow >= minContextWindow
				? {
						kind: "primary",
						cataloged: true,
						wireModelId: modelId,
						route: "gateway-anthropic",
						model: anthropicPrimary,
					}
				: undefined
		}
		const derivedBareAnthropic = resolveGatewayDerivedBase(
			spec,
			modelId,
			modelId,
			"anthropic",
			minContextWindow,
		)
		if (derivedBareAnthropic.matched) {
			return derivedBareAnthropic.plan
		}
		if (isGatewayAnthropicModelId(modelId)) {
			return resolveDeclaredOrUnlisted(
				spec,
				modelId,
				modelId,
				"anthropic-messages",
				"gateway-anthropic",
				minContextWindow,
			)
		}

		const openAIPrimary = findPrimaryModel("openai", modelId)
		if (openAIPrimary !== undefined) {
			return openAIPrimary.contextWindow >= minContextWindow
				? {
						kind: "primary",
						cataloged: true,
						wireModelId: modelId,
						route: "gateway-openai",
						model: openAIPrimary,
					}
				: undefined
		}
		const derivedBareOpenAI = resolveGatewayDerivedBase(
			spec,
			modelId,
			modelId,
			"openai",
			minContextWindow,
		)
		if (derivedBareOpenAI.matched) {
			return derivedBareOpenAI.plan
		}
		if (isGatewayOpenAIModelId(modelId)) {
			return resolveDeclaredOrUnlisted(
				spec,
				modelId,
				modelId,
				"openai-responses",
				"gateway-openai",
				minContextWindow,
			)
		}
	}

	// 5. Unified OpenAI-compatible route (`.../compat`) — requires a provider-qualified
	// target (`<upstream>/<model>`, with optional nested slashes) because Cloudflare AI
	// Gateway's `/compat` endpoint cannot route bare model IDs without an upstream provider.
	if (!isProviderQualifiedGatewayCompatTarget(modelId)) {
		return undefined
	}
	if (modelId.startsWith("workers-ai/")) {
		return resolveGatewayWorkersAiModelPlan(spec, modelId, minContextWindow)
	}

	if (modelId.startsWith("openrouter/")) {
		return resolveOpenRouterTargetPlan(
			spec,
			modelId,
			modelId.slice("openrouter/".length),
			minContextWindow,
			"gateway",
		)
	}

	return resolveDeclaredOrUnlisted(
		spec,
		modelId,
		modelId,
		"openai-completions",
		"gateway-compat",
		minContextWindow,
	)
}
