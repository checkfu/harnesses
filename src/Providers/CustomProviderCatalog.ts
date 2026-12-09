import {
	CUSTOM_PROVIDER_CATALOG_ENV,
	CustomProviderConfigError,
	PROVIDER_ID_PATTERN,
	assertNoDuplicateJsonKeys,
	formatSafeJsonParseError,
	toObjectMap,
} from "./CustomProviderJson.ts"
import { isValidModelId } from "./ModelResolution.ts"
import { isBuiltinProviderId, markCatalogOnlyProviderSpec } from "./Providers.ts"
import {
	DEFAULT_MIN_CONTEXT_WINDOW,
	DEFAULT_SYNTHESIZED_CONTEXT_WINDOW,
	MAX_MODEL_ID_LENGTH,
	isWireFormat,
} from "./Types.ts"
import type { ProviderModelDefaults, ProviderSpec, WireFormat } from "./Types.ts"

const MIN_OPENAI_RESPONSES_MAX_TOKENS = 16

const ALLOWED_MODEL_OVERRIDE_KEYS = new Set(["context_window", "max_tokens", "reasoning", "input"])

const ALLOWED_CATALOG_PROJECTION_KEYS = new Set([
	"id",
	"name",
	"format",
	"default_model",
	"allow_unlisted_models",
	"context_window",
	"max_tokens",
	"reasoning",
	"input",
	"models",
])

export const minMaxTokensForFormat = (format: WireFormat): number =>
	format === "openai-responses" ? MIN_OPENAI_RESPONSES_MAX_TOKENS : 1

export const parseModelDefaultsObject = (
	fields: ReadonlyMap<string, unknown>,
	label: string,
	minContextWindow: number,
	minMaxTokens: number,
	inheritedContextWindow?: number,
): ProviderModelDefaults | undefined => {
	let contextWindow: number | undefined
	const rawContextWindow = fields.get("context_window")
	if (rawContextWindow !== undefined) {
		if (
			typeof rawContextWindow !== "number" ||
			!Number.isInteger(rawContextWindow) ||
			rawContextWindow < minContextWindow
		) {
			throw new CustomProviderConfigError(
				`Invalid ${label} "context_window": must be an integer >= ${minContextWindow}.`,
			)
		}
		contextWindow = rawContextWindow
	}
	const effectiveContextWindow =
		contextWindow ?? inheritedContextWindow ?? DEFAULT_SYNTHESIZED_CONTEXT_WINDOW

	let maxTokens: number | undefined
	const rawMaxTokens = fields.get("max_tokens")
	if (rawMaxTokens !== undefined) {
		if (
			typeof rawMaxTokens !== "number" ||
			!Number.isInteger(rawMaxTokens) ||
			rawMaxTokens < minMaxTokens ||
			rawMaxTokens > effectiveContextWindow
		) {
			throw new CustomProviderConfigError(
				`Invalid ${label} "max_tokens": must be an integer between ${minMaxTokens} and ${effectiveContextWindow}.`,
			)
		}
		maxTokens = rawMaxTokens
	}

	let reasoning: boolean | undefined
	const rawReasoning = fields.get("reasoning")
	if (rawReasoning !== undefined) {
		if (typeof rawReasoning !== "boolean") {
			throw new CustomProviderConfigError(`Invalid ${label} "reasoning": must be a boolean.`)
		}
		reasoning = rawReasoning
	}

	let input: ReadonlyArray<"text" | "image"> | undefined
	const rawInput = fields.get("input")
	if (rawInput !== undefined) {
		if (!Array.isArray(rawInput) || rawInput.length === 0) {
			throw new CustomProviderConfigError(
				`Invalid ${label} "input": must be a non-empty array containing "text" and optionally "image".`,
			)
		}
		const modalities: Array<"text" | "image"> = []
		for (const rawItem of rawInput) {
			const item: unknown = rawItem
			if (item !== "text" && item !== "image") {
				throw new CustomProviderConfigError(
					`Invalid ${label} "input" entry: expected "text" or "image".`,
				)
			}
			if (!modalities.includes(item)) {
				modalities.push(item)
			}
		}
		if (!modalities.includes("text")) {
			throw new CustomProviderConfigError(`Invalid ${label} "input": must include "text".`)
		}
		input = modalities
	}

	if (
		contextWindow === undefined &&
		maxTokens === undefined &&
		reasoning === undefined &&
		input === undefined
	) {
		return undefined
	}
	return {
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(maxTokens === undefined ? {} : { maxTokens }),
		...(reasoning === undefined ? {} : { reasoning }),
		...(input === undefined ? {} : { input }),
	}
}

export const parseModelOverrides = (
	value: unknown,
	providerId: string,
	minContextWindow: number,
	minMaxTokens: number,
	inheritedContextWindow?: number,
): Readonly<Record<string, ProviderModelDefaults>> | undefined => {
	if (value === undefined) {
		return undefined
	}
	const modelsMap = toObjectMap(value)
	if (modelsMap === null) {
		throw new CustomProviderConfigError(
			`Custom provider "${providerId}" "models" must be a JSON object keyed by model ID.`,
		)
	}
	const entries: Array<readonly [string, ProviderModelDefaults]> = []
	for (const [modelId, rawModelConfig] of modelsMap.entries()) {
		if (!isValidModelId(modelId) || providerId.length + 1 + modelId.length > MAX_MODEL_ID_LENGTH) {
			throw new CustomProviderConfigError(
				`Invalid model ID in custom provider "${providerId}" models: must be 1..${MAX_MODEL_ID_LENGTH} characters (including "${providerId}/" prefix) without whitespace or control characters.`,
			)
		}
		const modelFields = toObjectMap(rawModelConfig)
		if (modelFields === null) {
			throw new CustomProviderConfigError(
				`Custom provider "${providerId}" models["${modelId}"] must be a JSON object.`,
			)
		}
		for (const key of modelFields.keys()) {
			if (!ALLOWED_MODEL_OVERRIDE_KEYS.has(key)) {
				throw new CustomProviderConfigError(
					`Unknown field "${key}" in custom provider "${providerId}" models["${modelId}"].`,
				)
			}
		}
		const defaults = parseModelDefaultsObject(
			modelFields,
			`custom provider "${providerId}" models["${modelId}"]`,
			minContextWindow,
			minMaxTokens,
			inheritedContextWindow,
		)
		entries.push([modelId, defaults ?? {}])
	}
	return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

/**
 * Serializes a stripped, header-free validation projection of custom providers
 * safe to bind onto public API Workers (`CHECKFU_PROVIDER_CATALOG`). Omits
 * `headers`, `secret_headers`, `auth`, and `base_url` completely.
 */
export const serializeCustomProviderCatalog = (providers: ReadonlyArray<ProviderSpec>): string =>
	JSON.stringify(
		providers.map((provider) => ({
			id: provider.id,
			name: provider.name,
			format: provider.defaultFormat,
			...(provider.defaultModel === undefined ? {} : { default_model: provider.defaultModel }),
			...(provider.allowUnlistedModels === undefined
				? {}
				: { allow_unlisted_models: provider.allowUnlistedModels }),
			...(provider.modelDefaults?.contextWindow === undefined
				? {}
				: { context_window: provider.modelDefaults.contextWindow }),
			...(provider.modelDefaults?.maxTokens === undefined
				? {}
				: { max_tokens: provider.modelDefaults.maxTokens }),
			...(provider.modelDefaults?.reasoning === undefined
				? {}
				: { reasoning: provider.modelDefaults.reasoning }),
			...(provider.modelDefaults?.input === undefined
				? {}
				: { input: provider.modelDefaults.input }),
			...(provider.models === undefined
				? {}
				: {
						models: Object.fromEntries(
							Object.entries(provider.models).map(([modelId, defaults]) => [
								modelId,
								{
									...(defaults.contextWindow === undefined
										? {}
										: { context_window: defaults.contextWindow }),
									...(defaults.maxTokens === undefined ? {} : { max_tokens: defaults.maxTokens }),
									...(defaults.reasoning === undefined ? {} : { reasoning: defaults.reasoning }),
									...(defaults.input === undefined ? {} : { input: defaults.input }),
								},
							]),
						),
					}),
		})),
	)

/**
 * Parses a stripped validation-only provider projection produced by
 * `serializeCustomProviderCatalog` (rejecting any headers, auth, or base URLs).
 */
export const parseCustomProviderCatalog = (
	raw: string,
	options?: { readonly minContextWindow?: number },
): ReadonlyArray<ProviderSpec> => {
	const trimmed = raw.trim()
	if (trimmed.length === 0) {
		return []
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(trimmed)
	} catch (error) {
		throw new CustomProviderConfigError(
			formatSafeJsonParseError(CUSTOM_PROVIDER_CATALOG_ENV, error),
		)
	}
	assertNoDuplicateJsonKeys(trimmed, CUSTOM_PROVIDER_CATALOG_ENV)
	if (!Array.isArray(parsed)) {
		throw new CustomProviderConfigError(`${CUSTOM_PROVIDER_CATALOG_ENV} must be a JSON array.`)
	}
	const minContextWindow = options?.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	const seenIds = new Set<string>()
	const specs: Array<ProviderSpec> = []
	for (let i = 0; i < parsed.length; i += 1) {
		const fields = toObjectMap(parsed[i])
		if (fields === null) {
			throw new CustomProviderConfigError(
				`${CUSTOM_PROVIDER_CATALOG_ENV}[${i}] must be a JSON object.`,
			)
		}
		for (const key of fields.keys()) {
			if (!ALLOWED_CATALOG_PROJECTION_KEYS.has(key)) {
				throw new CustomProviderConfigError(
					`Disallowed field "${key}" in ${CUSTOM_PROVIDER_CATALOG_ENV}[${i}].`,
				)
			}
		}
		const rawId = fields.get("id")
		if (typeof rawId !== "string" || !PROVIDER_ID_PATTERN.test(rawId)) {
			throw new CustomProviderConfigError(
				`Invalid provider id in ${CUSTOM_PROVIDER_CATALOG_ENV}[${i}].`,
			)
		}
		if (isBuiltinProviderId(rawId) || seenIds.has(rawId)) {
			throw new CustomProviderConfigError(
				`Invalid or duplicate provider id "${rawId}" in ${CUSTOM_PROVIDER_CATALOG_ENV}.`,
			)
		}
		seenIds.add(rawId)

		const rawName = fields.get("name")
		const name = typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : rawId

		const rawFormat = fields.get("format")
		if (typeof rawFormat !== "string" || !isWireFormat(rawFormat)) {
			throw new CustomProviderConfigError(
				`Invalid "format" for provider "${rawId}" in ${CUSTOM_PROVIDER_CATALOG_ENV}.`,
			)
		}
		const format: WireFormat = rawFormat

		const rawAllowUnlisted = fields.get("allow_unlisted_models")
		if (rawAllowUnlisted !== undefined && typeof rawAllowUnlisted !== "boolean") {
			throw new CustomProviderConfigError(
				`Invalid allow_unlisted_models for provider "${rawId}" in ${CUSTOM_PROVIDER_CATALOG_ENV}.`,
			)
		}

		const minMaxTokens = minMaxTokensForFormat(format)
		const modelDefaults = parseModelDefaultsObject(
			fields,
			`catalog provider "${rawId}"`,
			minContextWindow,
			minMaxTokens,
		)
		const models = parseModelOverrides(
			fields.get("models"),
			rawId,
			minContextWindow,
			minMaxTokens,
			modelDefaults?.contextWindow,
		)
		let defaultModel: string | undefined
		const rawDefaultModel = fields.get("default_model")
		if (rawDefaultModel !== undefined) {
			const prefix = `${rawId}/`
			if (
				typeof rawDefaultModel !== "string" ||
				rawDefaultModel.length > MAX_MODEL_ID_LENGTH ||
				!rawDefaultModel.startsWith(prefix) ||
				!isValidModelId(rawDefaultModel.slice(prefix.length))
			) {
				throw new CustomProviderConfigError(
					`Invalid default_model for provider "${rawId}" in ${CUSTOM_PROVIDER_CATALOG_ENV}.`,
				)
			}
			defaultModel = rawDefaultModel
		}

		specs.push(
			markCatalogOnlyProviderSpec({
				id: rawId,
				name,
				source: "custom",
				...(defaultModel === undefined ? {} : { defaultModel }),
				defaultFormat: format,
				formats: [format],
				auth: { kind: "none" },
				resolveBareModelIds: false,
				allowUnlistedModels: rawAllowUnlisted ?? true,
				...(modelDefaults === undefined ? {} : { modelDefaults }),
				...(models === undefined ? {} : { models }),
			}),
		)
	}
	return specs
}
