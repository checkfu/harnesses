import type {
	AnyModel,
	Api,
	Model,
	ModelType,
	ModelTypeMap,
	Provider,
	ProviderAuth,
	ProviderStreams,
} from "@earendil-works/pi-ai"
import { createModels, createProvider, isModelType } from "@earendil-works/pi-ai/models"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { synthesizeProviderModel } from "./ModelMaterialization.ts"
import { allProviders } from "./Providers.ts"
import { EMPTY_AUTH_CONTEXT, buildProviderAuth } from "./RuntimeAuth.ts"
import { assertRuntimeProviderSpec, resolveProviderBaseUrl } from "./RuntimeEndpoints.ts"
import { buildProviderApiStreams } from "./RuntimeStreams.ts"
import { createLazyModelsLoader } from "./StaticCatalogs.ts"
import { DEFAULT_MIN_CONTEXT_WINDOW } from "./Types.ts"
import type { ProviderRuntimeConfig, ProviderSpec, WireFormat } from "./Types.ts"

interface BuiltProviderMetadata {
	readonly spec: ProviderSpec
	readonly config: ProviderRuntimeConfig
	readonly resolvedBaseUrl: string
}

const BUILT_PROVIDER_METADATA = new WeakMap<Provider<Api>, BuiltProviderMetadata>()

const resolveEffectiveContextFloor = (
	registryFloor: number,
	providerConfig: ProviderRuntimeConfig,
): number =>
	providerConfig.minContextWindow === undefined
		? registryFloor
		: Math.max(registryFloor, providerConfig.minContextWindow)

const bindProviderToRegistryFloor = (
	provider: Provider<Api>,
	registryFloor: number,
): Provider<Api> => {
	const meta = BUILT_PROVIDER_METADATA.get(provider)
	if (meta === undefined) {
		return provider
	}
	const effectiveFloor = resolveEffectiveContextFloor(registryFloor, meta.config)
	const standaloneFloor = meta.config.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	if (effectiveFloor === standaloneFloor) {
		return provider
	}
	const effectiveConfig: ProviderRuntimeConfig = {
		...meta.config,
		minContextWindow: effectiveFloor,
	}
	const getModels = createLazyModelsLoader(meta.spec, meta.resolvedBaseUrl, effectiveConfig)
	const bound: Provider<Api> = {
		...provider,
		getModels,
		getAllModels: getModels,
	}
	BUILT_PROVIDER_METADATA.set(bound, {
		spec: meta.spec,
		config: effectiveConfig,
		resolvedBaseUrl: meta.resolvedBaseUrl,
	})
	return bound
}

export interface BuildPiProviderOverrides {
	readonly streams?: ProviderStreams
	readonly auth?: ProviderAuth
}

export const buildPiProvider = (
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
	overrides?: BuildPiProviderOverrides,
): Provider<WireFormat> => {
	assertRuntimeProviderSpec(spec)
	const resolvedBaseUrl = resolveProviderBaseUrl(spec, config)
	const apiMap = buildProviderApiStreams(spec, resolvedBaseUrl, config, overrides?.streams)
	const provider = createProvider<WireFormat>({
		id: spec.id,
		name: spec.name,
		baseUrl: resolvedBaseUrl,
		...(spec.headers === undefined ? {} : { headers: { ...spec.headers } }),
		auth: overrides?.auth ?? buildProviderAuth(spec, config),
		models: [],
		api: apiMap,
	})
	const getModels = createLazyModelsLoader(spec, resolvedBaseUrl, config)
	const compiled: Provider<WireFormat> = {
		...provider,
		getModels,
		getAllModels: getModels,
	}
	BUILT_PROVIDER_METADATA.set(compiled, { spec, config, resolvedBaseUrl })
	return compiled
}

export const withDynamicModelLookup = (
	base: MutableModels,
	config: ProviderRuntimeConfig,
): MutableModels => {
	const minContextWindow = config.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	for (const provider of base.getProviders()) {
		if (BUILT_PROVIDER_METADATA.has(provider)) {
			const bound = bindProviderToRegistryFloor(provider, minContextWindow)
			if (bound !== provider) {
				base.setProvider(bound)
			}
		}
	}
	const isEligibleChatModel = (model: Model<Api>): boolean =>
		model.contextWindow >= minContextWindow
	const isEligibleAnyModel = (model: AnyModel): boolean =>
		!isModelType(model, "chat") || model.contextWindow >= minContextWindow

	// Dynamic model synthesis runs only for providers built via `buildPiProvider`, whose
	// authoritative `ProviderSpec` and runtime config are tracked in `BUILT_PROVIDER_METADATA`.
	// Externally constructed `Provider` instances (e.g. Pi's `createProvider`) remain strictly
	// static-only so opaque proxy endpoints, wire codecs, limits, allowlists, and non-chat
	// catalogs are never guessed or bypassed.
	const resolveChatModel = (providerId: string, id: string): Model<Api> | undefined => {
		const registered = base.getProvider(providerId)
		if (registered === undefined) {
			return undefined
		}
		const meta = BUILT_PROVIDER_METADATA.get(registered)
		if (meta !== undefined) {
			const effectiveFloor = resolveEffectiveContextFloor(minContextWindow, meta.config)
			return synthesizeProviderModel(meta.spec, id, {
				...meta.config,
				minContextWindow: effectiveFloor,
			})
		}
		const cataloged = base.getModel(providerId, id)
		return cataloged !== undefined && isEligibleChatModel(cataloged) ? cataloged : undefined
	}
	function getModelsOfType<TType extends ModelType>(
		type: TType,
		provider?: string,
	): ReadonlyArray<ModelTypeMap[TType]>
	function getModelsOfType(
		type: ModelType,
		provider?: string,
	): ReadonlyArray<ModelTypeMap[ModelType]> {
		if (type === "chat") {
			return base.getModelsOfType("chat", provider).filter(isEligibleChatModel)
		}
		return base.getModelsOfType(type, provider)
	}
	function getModelOfType<TType extends ModelType>(
		type: TType,
		providerId: string,
		id: string,
	): ModelTypeMap[TType] | undefined
	function getModelOfType(
		type: ModelType,
		providerId: string,
		id: string,
	): ModelTypeMap[ModelType] | undefined {
		if (type === "chat") {
			return resolveChatModel(providerId, id)
		}
		return base.getModelOfType(type, providerId, id)
	}
	function getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: Parameters<MutableModels["getAvailableOfType"]>[2],
	): Promise<ReadonlyArray<ModelTypeMap[TType]>>
	async function getAvailableOfType(
		type: ModelType,
		providerId?: string,
		options?: Parameters<MutableModels["getAvailableOfType"]>[2],
	): Promise<ReadonlyArray<ModelTypeMap[ModelType]>> {
		if (type === "chat") {
			return (await base.getAvailableOfType("chat", providerId, options)).filter(
				isEligibleChatModel,
			)
		}
		return base.getAvailableOfType(type, providerId, options)
	}
	return {
		getProviders: () => base.getProviders(),
		getProvider: (id) => base.getProvider(id),
		getModels: (provider) => base.getModels(provider).filter(isEligibleChatModel),
		getAllModels: (provider) => base.getAllModels(provider).filter(isEligibleAnyModel),
		getModelsOfType,
		getModel: (providerId, id) => resolveChatModel(providerId, id),
		getModelOfType,
		refresh: (options) => base.refresh(options),
		checkAuth: (providerId, options) => base.checkAuth(providerId, options),
		getAvailable: async (providerId, options) =>
			(await base.getAvailable(providerId, options)).filter(isEligibleChatModel),
		getAvailableOfType,
		getAllAvailable: async (providerId, options) =>
			(await base.getAllAvailable(providerId, options)).filter(isEligibleAnyModel),
		getAuth: base.getAuth.bind(base),
		login: (providerId, type, interaction, options) =>
			base.login(providerId, type, interaction, options),
		logout: (providerId, options) => base.logout(providerId, options),
		stream: (model, context, options) => base.stream(model, context, options),
		complete: (model, context, options) => base.complete(model, context, options),
		streamSimple: (model, context, options) => base.streamSimple(model, context, options),
		completeSimple: (model, context, options) => base.completeSimple(model, context, options),
		streamDeferred: (model, handle, options) => base.streamDeferred(model, handle, options),
		fetchDeferred: (model, handle, options) => base.fetchDeferred(model, handle, options),
		cancelDeferred: (model, handle, options) => base.cancelDeferred(model, handle, options),
		generateImages: (model, context, options) => base.generateImages(model, context, options),
		classify: (model, context, options) => base.classify(model, context, options),
		setProvider: (provider) => {
			base.setProvider(bindProviderToRegistryFloor(provider, minContextWindow))
		},
		deleteProvider: (id) => base.deleteProvider(id),
		clearProviders: () => {
			base.clearProviders()
		},
	}
}

export const createProviderModels = (config: ProviderRuntimeConfig): MutableModels => {
	const providers = allProviders(config.customProviders)
	const models = createModels({ authContext: EMPTY_AUTH_CONTEXT })
	for (const spec of providers) {
		models.setProvider(buildPiProvider(spec, config))
	}
	return withDynamicModelLookup(models, config)
}
