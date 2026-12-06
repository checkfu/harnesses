import {
	isValidModelId,
	resolveProviderDispatchPlan,
	resolveProviderModelPlan,
} from "./ModelResolution.ts"
import { BUILTIN_PROVIDERS, allProviders, findProvider } from "./Providers.ts"
import type { BuiltinProviderId } from "./Providers.ts"
import { DEFAULT_MIN_CONTEXT_WINDOW, MAX_MODEL_ID_LENGTH } from "./Types.ts"
import type { ProviderSpec, ResolvedModelSpecifier, WireFormat } from "./Types.ts"

export {
	getCloudflareAiGatewayCatalogIndex,
	getCloudflareWorkersAiCatalogIndex,
	getKnownNonChatModelIds,
	getOpenRouterCatalogEntry,
	getOpenRouterCatalogIndex,
} from "./CatalogIndex.ts"

export {
	CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES,
	CUSTOM_PROVIDERS_ENV,
	CUSTOM_PROVIDER_CATALOG_ENV,
	CUSTOM_PROVIDER_SECRET_ENV_PREFIX,
	CustomProviderConfigError,
	assertCloudflareWorkerEnvByteLimit,
	assertValidCustomProviderCredentials,
	isCustomProviderSecretEnv,
	isValidHeaderValue,
	parseCustomProviderCatalog,
	parseCustomProvidersManifest,
	serializeCustomProviderCatalog,
	usesLoopbackHttpBaseUrl,
	utf8ByteLength,
	validateCustomProviderCredentials,
} from "./CustomProviders.ts"

export { parseLoopbackBaseUrl, parseProviderBaseUrl } from "./Fetch.ts"
export {
	BUILTIN_PROVIDERS,
	BUILTIN_PROVIDER_IDS,
	CLOUDFLARE_ACCOUNT_ID_ENV,
	CLOUDFLARE_AI_API_KEY_ENV,
	CLOUDFLARE_GATEWAY_ID_ENV,
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL,
	DEFAULT_OPENROUTER_BASE_URL,
	allProviders,
	checkProviderCredentials,
	defineProvider,
	findProvider,
	inferProviderForApiKey,
	isBuiltinProviderId,
	providerRequiredConfigEnvs,
	providerRequiredSecretEnvs,
	shouldBindCloudflareAiGateway,
} from "./Providers.ts"
export type { BuiltinProviderId } from "./Providers.ts"
export { DEFAULT_MIN_CONTEXT_WINDOW, MAX_MODEL_ID_LENGTH, WIRE_FORMATS } from "./Types.ts"
export type {
	CloudflareAiBindingLike,
	ProviderCredentialCheck,
	ProviderRuntimeConfig,
	ProviderSpec,
	ResolvedModelSpecifier,
	WireFormat,
} from "./Types.ts"

const splitModelSpecifier = (specifier: string) => {
	const slash = specifier.indexOf("/")
	return slash > 0
		? { providerId: specifier.slice(0, slash), modelId: specifier.slice(slash + 1) }
		: { providerId: null, modelId: specifier }
}

export interface DefaultProviderModel {
	readonly provider: BuiltinProviderId
	readonly modelId: string
	readonly specifier: string
}

export const DEFAULT_PROVIDER_MODELS: ReadonlyArray<DefaultProviderModel> = BUILTIN_PROVIDERS.map(
	(provider) => ({
		provider: provider.id,
		modelId: splitModelSpecifier(provider.defaultModel).modelId,
		specifier: provider.defaultModel,
	}),
)

export interface ResolveModelSpecifierOptions {
	readonly customProviders?: ReadonlyArray<ProviderSpec>
	readonly minContextWindow?: number
}

export const supportsProviderDispatchFormat = (
	selection: Pick<ResolvedModelSpecifier, "provider" | "modelId">,
	wireFormat: WireFormat,
	options?: ResolveModelSpecifierOptions,
): boolean => {
	const spec = findProvider(selection.provider, options?.customProviders)
	return (
		spec !== undefined &&
		resolveProviderDispatchPlan(spec, selection.modelId, wireFormat, options?.minContextWindow) !==
			undefined
	)
}

export const resolveModelSpecifier = (
	requestedModelId: string,
	options?: ResolveModelSpecifierOptions,
): ResolvedModelSpecifier | null => {
	if (requestedModelId.length === 0 || requestedModelId.length > MAX_MODEL_ID_LENGTH) {
		return null
	}
	const minContextWindow = options?.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	const { providerId, modelId } = splitModelSpecifier(requestedModelId)
	if (providerId !== null) {
		const provider = findProvider(providerId, options?.customProviders)
		if (provider === undefined) {
			return null
		}
		const plan = resolveProviderModelPlan(provider, modelId, minContextWindow)
		return plan === undefined ? null : { provider: provider.id, modelId, cataloged: plan.cataloged }
	}
	if (!isValidModelId(modelId)) {
		return null
	}
	for (const provider of allProviders(options?.customProviders)) {
		if (!provider.resolveBareModelIds) {
			continue
		}
		const plan = resolveProviderModelPlan(provider, modelId, minContextWindow)
		if (plan !== undefined && plan.cataloged) {
			return { provider: provider.id, modelId, cataloged: true }
		}
	}
	return null
}

export const formatSupportedProviders = (customProviders?: ReadonlyArray<ProviderSpec>): string =>
	allProviders(customProviders)
		.map((provider) => provider.id)
		.join(", ")

export { BUILTIN_PROVIDERS as DEFAULT_PROVIDERS }
