import type { AgentTool } from "../Protocol/ProtocolSchemas.ts"
import type { AgentHarness } from "../Protocol/HarnessIds.ts"
import { supportsProviderDispatchFormat } from "../Providers/Catalog.ts"
import type { ProviderSpec, ResolvedModelSpecifier, WireFormat } from "../Providers/Catalog.ts"
import { resolveCatalogModel } from "../Pi/PiCatalog.ts"

export const CUSTOM_MANAGED_MODEL_PREFIX = "checkfu/"
export const CUSTOM_MANAGED_MODEL_TOOL_NAME = "checkfu_generate_text"

export const declaresManagedModelTool = (tools: ReadonlyArray<AgentTool>): boolean =>
	tools.some((tool) => tool.type === "custom" && tool.name === CUSTOM_MANAGED_MODEL_TOOL_NAME)

export const managedModelToolConflict = (
	harness: AgentHarness,
	model: string,
	tools: ReadonlyArray<AgentTool>,
): string | null =>
	harness === "custom" &&
	model.startsWith(CUSTOM_MANAGED_MODEL_PREFIX) &&
	declaresManagedModelTool(tools)
		? `The custom tool "${CUSTOM_MANAGED_MODEL_TOOL_NAME}" is reserved when using a Checkfu-managed model.`
		: null

export const resolveCustomManagedModel = (
	id: string,
	customProviders?: ReadonlyArray<ProviderSpec>,
) => {
	if (!id.startsWith(CUSTOM_MANAGED_MODEL_PREFIX)) {
		return null
	}
	const specifier = id.slice(CUSTOM_MANAGED_MODEL_PREFIX.length)
	const model = resolveCatalogModel(specifier, customProviders)
	if (model === null || !specifier.startsWith(model.provider + "/")) {
		return null
	}
	return { provider: model.provider, id: model.modelId }
}

// The runtime identifies externally managed BYOH models as "custom". A
// Checkfu-managed BYOH model uses the provider of the nested model instead.
export const harnessModelProvider = (
	harness: AgentHarness,
	provider: string,
	modelId: string,
	customProviders?: ReadonlyArray<ProviderSpec>,
) =>
	harness === "custom" ? resolveCustomManagedModel(modelId, customProviders)?.provider : provider

const deepSeekOpenRouterId = "deepseek/deepseek-v4.1-flash"
const deepSeekOpenRouterSpecifier = `openrouter/${deepSeekOpenRouterId}` as const

const isOpenRouterDeepSeek = (model: ResolvedModelSpecifier | null): boolean =>
	model?.provider === "openrouter" && model.modelId === deepSeekOpenRouterId && model.cataloged

const gatewayDeepSeekModels = new Set([deepSeekOpenRouterId, "deepseek/deepseek-v4.1-flash-1017"])

const isConfiguredDeepSeek = (
	model: ResolvedModelSpecifier | null,
	customProviders?: ReadonlyArray<ProviderSpec>,
): model is ResolvedModelSpecifier =>
	model !== null &&
	gatewayDeepSeekModels.has(model.modelId) &&
	customProviders?.some(({ id }) => id === model.provider) === true &&
	supportsProviderDispatchFormat(model, "anthropic-messages", { customProviders })

export const harnessWireFormats = {
	codex: "openai-responses",
	"claude-code": "anthropic-messages",
	opencode: "anthropic-messages",
	antigravity: "openai-completions",
	"grok-build": "openai-completions",
} as const satisfies Partial<Record<AgentHarness, WireFormat>>

export const supportsHarnessModel = (
	harness: AgentHarness,
	model: ResolvedModelSpecifier | null,
	customProviders?: ReadonlyArray<ProviderSpec>,
): boolean => {
	if (harness === "pi") {
		return true
	}
	if (model === null) {
		return false
	}
	if (harness === "custom") {
		return model.provider === "custom"
	}
	if (harness === "deepseek") {
		return (
			model.provider === "deepseek" ||
			isOpenRouterDeepSeek(model) ||
			isConfiguredDeepSeek(model, customProviders)
		)
	}
	const format = harnessWireFormats[harness]
	return supportsProviderDispatchFormat(
		model,
		format,
		customProviders === undefined ? undefined : { customProviders },
	)
}

const directDeepSeekFlash = "deepseek-flash"
const directDeepSeekModels = [directDeepSeekFlash, "deepseek-v4-pro"] as const

/** The DeepSeek Messages route supports image input on its Flash model. */
export const deepSeekDirectAcceptsImages = (modelId: string): boolean =>
	modelId === directDeepSeekFlash

export const DEEPSEEK_HARNESS_MODELS = [
	...directDeepSeekModels,
	deepSeekOpenRouterSpecifier,
] as const

export const resolveHarnessModel = (
	harness: AgentHarness,
	id: string,
	catalog: ResolvedModelSpecifier | null,
	customProviders?: ReadonlyArray<ProviderSpec>,
): ResolvedModelSpecifier | null => {
	if (harness === "custom") {
		if (
			id.startsWith(CUSTOM_MANAGED_MODEL_PREFIX) &&
			resolveCustomManagedModel(id, customProviders) === null
		) {
			return null
		}
		return id.trim().length === 0 ? null : { provider: "custom", modelId: id, cataloged: false }
	}
	if (harness !== "deepseek") {
		return catalog
	}
	if (
		(id === deepSeekOpenRouterSpecifier && isOpenRouterDeepSeek(catalog)) ||
		isConfiguredDeepSeek(catalog, customProviders)
	) {
		return catalog
	}
	const modelId = id.startsWith("deepseek/") ? id.slice("deepseek/".length) : id
	return directDeepSeekModels.some((supported) => supported === modelId)
		? { provider: "deepseek", modelId, cataloged: true }
		: null
}
