import type { Api, Model } from "@earendil-works/pi-ai"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"
import { getIndexedOpenAICompletionsCompat, hydrateIndexedModel } from "./CatalogCapabilities.ts"
import {
	getCloudflareAiGatewayCatalogIndex,
	getCloudflareWorkersAiCatalogIndex,
	getOpenRouterCatalogIndex,
} from "./CatalogIndex.ts"
import { parsePinnedProviderBaseUrl } from "./Fetch.ts"
import {
	isWireFormatModel,
	mergeGatewayCompat,
	synthesizeProviderModel,
} from "./ModelMaterialization.ts"
import { BUILTIN_PROVIDERS } from "./Providers.ts"
import { resolveCloudflareGatewayTransport, resolveRouteBaseUrl } from "./RuntimeEndpoints.ts"
import { DEFAULT_MIN_CONTEXT_WINDOW } from "./Types.ts"
import type { ProviderRuntimeConfig, ProviderSpec, WireFormat } from "./Types.ts"

const filterWireModels = (
	catalog: Readonly<Record<string, Model<Api>>>,
): ReadonlyArray<Model<WireFormat>> => Object.values(catalog).filter(isWireFormatModel)

const ANTHROPIC_WIRE_MODELS = filterWireModels(ANTHROPIC_MODELS)
const OPENAI_WIRE_MODELS = filterWireModels(OPENAI_MODELS)

const STATIC_PRIMARY_CATALOGS = new Map<string, ReadonlyArray<Model<WireFormat>>>([
	["openai", OPENAI_WIRE_MODELS],
	["anthropic", ANTHROPIC_WIRE_MODELS],
])

const SHARED_BUILTIN_CATALOG_IDS = new Set(["openai", "anthropic", "openrouter"])
const SHARED_BUILTIN_CATALOG_CACHE = new Map<string, ReadonlyArray<Model<WireFormat>>>()

const BUILTIN_CANONICAL_SPECS = new Map<string, ProviderSpec>(
	BUILTIN_PROVIDERS.map((provider) => [provider.id, provider]),
)

const formatsEqual = (left: ReadonlyArray<WireFormat>, right: ReadonlyArray<WireFormat>): boolean =>
	left.length === right.length && left.every((format, index) => format === right[index])

const declaredProviderModelIds = (spec: ProviderSpec): ReadonlyArray<string> => {
	const ids: Array<string> = []
	const seen = new Set<string>()
	const add = (id: string) => {
		if (!seen.has(id)) {
			seen.add(id)
			ids.push(id)
		}
	}
	if (spec.models !== undefined) {
		for (const id of Object.keys(spec.models)) {
			add(id)
		}
	}
	if (spec.source === "custom" && spec.defaultModel !== undefined) {
		const prefix = `${spec.id}/`
		const stripped = spec.defaultModel.startsWith(prefix)
			? spec.defaultModel.slice(prefix.length)
			: spec.defaultModel
		if (stripped.length > 0) {
			add(stripped)
		}
	}
	return ids
}

const staticModelsForProvider = (
	spec: ProviderSpec,
	resolvedBaseUrl: string,
	config: ProviderRuntimeConfig,
): ReadonlyArray<Model<WireFormat>> => {
	const minContextWindow = config.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	const models: Array<Model<WireFormat>> = []
	const seen = new Set<string>()
	const pushUnique = (model: Model<WireFormat>) => {
		if (!seen.has(model.id)) {
			seen.add(model.id)
			models.push(model)
		}
	}

	if (spec.id === "openrouter") {
		const anthropicBaseUrl = resolveRouteBaseUrl(spec, "openrouter-anthropic", config)
		const completionsBaseUrl = resolveRouteBaseUrl(spec, "openrouter-completions", config)
		for (const entry of getOpenRouterCatalogIndex().values()) {
			if (entry.contextWindow < minContextWindow || !spec.formats.includes(entry.api)) {
				continue
			}
			pushUnique(
				hydrateIndexedModel(entry, {
					provider: spec.id,
					baseUrl: entry.api === "anthropic-messages" ? anthropicBaseUrl : completionsBaseUrl,
				}),
			)
		}
	} else if (spec.id === "cloudflare-ai-gateway") {
		const transportRoot = resolveCloudflareGatewayTransport(spec, config).root
		for (const entry of getCloudflareAiGatewayCatalogIndex().values()) {
			if (entry.contextWindow < minContextWindow || !spec.formats.includes(entry.api)) {
				continue
			}
			const baseUrl =
				entry.api === "anthropic-messages"
					? `${transportRoot}/anthropic`
					: entry.api === "openai-responses"
						? `${transportRoot}/openai`
						: `${transportRoot}/compat`
			pushUnique(
				hydrateIndexedModel(entry, {
					provider: spec.id,
					baseUrl,
					...(entry.api === "openai-completions"
						? {
								openAICompletionsCompatOverride: mergeGatewayCompat(
									getIndexedOpenAICompletionsCompat(entry.compatIndex),
								),
							}
						: {}),
				}),
			)
		}
	} else if (spec.id === "cloudflare-workers-ai") {
		for (const entry of getCloudflareWorkersAiCatalogIndex().values()) {
			if (entry.contextWindow < minContextWindow || !spec.formats.includes(entry.api)) {
				continue
			}
			pushUnique(hydrateIndexedModel(entry, { provider: spec.id, baseUrl: resolvedBaseUrl }))
		}
	} else {
		const catalog = STATIC_PRIMARY_CATALOGS.get(spec.id)
		if (catalog !== undefined) {
			for (const model of catalog) {
				if (model.contextWindow < minContextWindow || !spec.formats.includes(model.api)) {
					continue
				}
				pushUnique(
					model.baseUrl === resolvedBaseUrl ? model : { ...model, baseUrl: resolvedBaseUrl },
				)
			}
		}
	}

	for (const declaredId of declaredProviderModelIds(spec)) {
		if (seen.has(declaredId)) {
			continue
		}
		const synthesized = synthesizeProviderModel(spec, declaredId, config)
		if (synthesized !== undefined) {
			pushUnique(synthesized)
		}
	}
	return models
}

export const createLazyModelsLoader = (
	spec: ProviderSpec,
	resolvedBaseUrl: string,
	config: ProviderRuntimeConfig,
): (() => ReadonlyArray<Model<WireFormat>>) => {
	const minContextWindow = config.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	const canonicalBuiltin = BUILTIN_CANONICAL_SPECS.get(spec.id)
	const canonicalBaseUrl =
		canonicalBuiltin?.baseUrl === undefined
			? undefined
			: parsePinnedProviderBaseUrl(canonicalBuiltin.baseUrl, `provider "${spec.id}" baseUrl`)
					.baseUrl
	const canShareCatalog =
		spec.source === "builtin" &&
		SHARED_BUILTIN_CATALOG_IDS.has(spec.id) &&
		spec.models === undefined &&
		canonicalBuiltin !== undefined &&
		canonicalBaseUrl !== undefined &&
		resolvedBaseUrl === canonicalBaseUrl &&
		formatsEqual(spec.formats, canonicalBuiltin.formats)
	let localCache: ReadonlyArray<Model<WireFormat>> | undefined
	return () => {
		if (canShareCatalog) {
			const cacheKey = `${spec.id}:${minContextWindow}`
			let cached = SHARED_BUILTIN_CATALOG_CACHE.get(cacheKey)
			if (cached === undefined) {
				cached = staticModelsForProvider(spec, resolvedBaseUrl, config)
				SHARED_BUILTIN_CATALOG_CACHE.set(cacheKey, cached)
			}
			return cached
		}
		localCache ??= staticModelsForProvider(spec, resolvedBaseUrl, config)
		return localCache
	}
}
