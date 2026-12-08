import {
	BUILTIN_PROVIDERS,
	DEFAULT_PROVIDER_MODELS,
	allProviders,
	checkProviderCredentials,
	findProvider,
	formatSupportedProviders,
	resolveModelSpecifier,
} from "../Providers/Catalog.ts"
import type {
	ProviderRuntimeConfig,
	ProviderSpec,
	ResolvedModelSpecifier,
} from "../Providers/Catalog.ts"
import { PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW } from "./PiContextBudget.ts"

export { allProviders }

export const PROVIDER_API_KEY_ENV: Readonly<Record<string, string>> = Object.fromEntries(
	BUILTIN_PROVIDERS.flatMap((provider) =>
		provider.auth.kind === "bearer" || provider.auth.kind === "api_key_header"
			? [[provider.id, provider.auth.env] as const]
			: [],
	),
)

export const resolveCatalogModel = (
	requestedModelId: string,
	customProviders?: ReadonlyArray<ProviderSpec>,
): ResolvedModelSpecifier | null =>
	resolveModelSpecifier(requestedModelId, {
		...(customProviders === undefined ? {} : { customProviders }),
		minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	})

export const supportedProvidersDescription = (
	customProviders?: ReadonlyArray<ProviderSpec>,
): string => formatSupportedProviders(customProviders)

export const checkCatalogProviderCredentials = (
	providerId: string,
	config: Pick<ProviderRuntimeConfig, "env" | "aiBinding">,
	customProviders?: ReadonlyArray<ProviderSpec>,
) => {
	const provider = findProvider(providerId, customProviders)
	if (provider === undefined) {
		return {
			ok: false as const,
			missing: [] as ReadonlyArray<string>,
			message: `Unknown provider "${providerId}".`,
		}
	}
	return checkProviderCredentials(provider, config)
}

export const suggestedCatalogModelIds = (customProviders: ReadonlyArray<ProviderSpec>) => {
	const ids = new Set(DEFAULT_PROVIDER_MODELS.map(({ specifier }) => specifier))
	for (const provider of customProviders) {
		if (provider.defaultModel !== undefined) {
			ids.add(provider.defaultModel)
		}
		for (const modelId of Object.keys(provider.models ?? {})) {
			ids.add(`${provider.id}/${modelId}`)
		}
	}
	return [...ids].filter((id) => resolveCatalogModel(id, customProviders) !== null).sort()
}
