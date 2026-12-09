import {
	parseAuth,
	parseSecretHeaders,
	parseStaticHeaders,
	validateHeaderConflicts,
} from "./CustomProviderAuth.ts"
import {
	minMaxTokensForFormat,
	parseCustomProviderCatalog,
	parseModelDefaultsObject,
	parseModelOverrides,
	serializeCustomProviderCatalog,
} from "./CustomProviderCatalog.ts"
import {
	FORBIDDEN_INLINE_SECRET_KEYS,
	assertValidCustomProviderCredentials,
	isCustomProviderSecretEnv,
	isValidHeaderValue,
	usesLoopbackHttpBaseUrl,
	validateCustomProviderCredentials,
} from "./CustomProviderCredentials.ts"
import {
	CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES,
	CUSTOM_PROVIDERS_ENV,
	CUSTOM_PROVIDER_CATALOG_ENV,
	CUSTOM_PROVIDER_SECRET_ENV_PREFIX,
	CustomProviderConfigError,
	PROVIDER_ID_PATTERN,
	assertCloudflareWorkerEnvByteLimit,
	assertNoDuplicateJsonKeys,
	formatSafeJsonParseError,
	toObjectMap,
	utf8ByteLength,
} from "./CustomProviderJson.ts"
import { parseProviderBaseUrl } from "./Fetch.ts"
import { isValidModelId } from "./ModelResolution.ts"
import { isBuiltinProviderId } from "./Providers.ts"
import {
	DEFAULT_MIN_CONTEXT_WINDOW,
	MAX_MODEL_ID_LENGTH,
	isWireFormat,
	ownProperty,
} from "./Types.ts"
import type { ProviderSpec, WireFormat } from "./Types.ts"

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
	serializeCustomProviderCatalog,
	usesLoopbackHttpBaseUrl,
	utf8ByteLength,
	validateCustomProviderCredentials,
}

const ALLOWED_PROVIDER_KEYS = new Set([
	"id",
	"name",
	"format",
	"base_url",
	"default_model",
	"auth",
	"api_key_env",
	"headers",
	"secret_headers",
	"context_window",
	"max_tokens",
	"reasoning",
	"input",
	"models",
])

const parseProviderEntry = (
	id: string,
	fields: ReadonlyMap<string, unknown>,
	options: {
		readonly allowLoopbackHttp: boolean
		readonly minContextWindow: number
		readonly seenIds: Set<string>
	},
): ProviderSpec => {
	if (!PROVIDER_ID_PATTERN.test(id)) {
		throw new CustomProviderConfigError(
			`Invalid custom provider id "${id}": must match /^[a-z][a-z0-9-]{0,63}$/.`,
		)
	}
	if (isBuiltinProviderId(id)) {
		throw new CustomProviderConfigError(
			`Custom provider id "${id}" collides with a built-in provider.`,
		)
	}
	if (options.seenIds.has(id)) {
		throw new CustomProviderConfigError(`Duplicate custom provider id "${id}".`)
	}
	options.seenIds.add(id)

	for (const key of fields.keys()) {
		if (FORBIDDEN_INLINE_SECRET_KEYS.has(key)) {
			throw new CustomProviderConfigError(
				`Custom provider "${id}" must not contain inline secret "${key}". Put secrets in environment variables and reference them with "api_key_env" or "secret_headers".`,
			)
		}
		if (!ALLOWED_PROVIDER_KEYS.has(key)) {
			throw new CustomProviderConfigError(`Unknown field "${key}" in custom provider "${id}".`)
		}
	}

	const rawName = fields.get("name")
	if (rawName !== undefined && (typeof rawName !== "string" || rawName.trim().length === 0)) {
		throw new CustomProviderConfigError(
			`Custom provider "${id}" "name" must be a non-empty string.`,
		)
	}
	const name = rawName === undefined ? id : rawName.trim()

	const rawFormat = fields.get("format")
	if (typeof rawFormat !== "string" || !isWireFormat(rawFormat)) {
		throw new CustomProviderConfigError(
			`Custom provider "${id}" has an unsupported "format". Expected "openai-responses", "openai-completions", or "anthropic-messages".`,
		)
	}
	const format: WireFormat = rawFormat

	const rawBaseUrl = fields.get("base_url")
	if (typeof rawBaseUrl !== "string" || rawBaseUrl.trim().length === 0) {
		throw new CustomProviderConfigError(`Custom provider "${id}" requires a non-empty "base_url".`)
	}
	let baseUrl: string
	try {
		baseUrl = parseProviderBaseUrl(rawBaseUrl, {
			allowLoopbackHttp: options.allowLoopbackHttp,
			label: `custom provider "${id}" base_url`,
		})
	} catch (error) {
		throw new CustomProviderConfigError(
			error instanceof Error ? error.message : `Invalid base_url for custom provider "${id}".`,
		)
	}

	const auth = parseAuth(fields, id, name, format)
	const headers = parseStaticHeaders(fields.get("headers"), id)
	const secretHeaders = parseSecretHeaders(fields.get("secret_headers"), id)
	validateHeaderConflicts(id, auth, headers, secretHeaders)
	const minMaxTokens = minMaxTokensForFormat(format)
	const modelDefaults = parseModelDefaultsObject(
		fields,
		`custom provider "${id}"`,
		options.minContextWindow,
		minMaxTokens,
	)
	const models = parseModelOverrides(
		fields.get("models"),
		id,
		options.minContextWindow,
		minMaxTokens,
		modelDefaults?.contextWindow,
	)

	let defaultModel: string | undefined
	const rawDefaultModel = fields.get("default_model")
	if (rawDefaultModel !== undefined) {
		if (typeof rawDefaultModel !== "string" || !isValidModelId(rawDefaultModel)) {
			throw new CustomProviderConfigError(
				`Custom provider "${id}" "default_model" must be a non-empty model ID without whitespace or control characters.`,
			)
		}
		const prefix = `${id}/`
		const wireModelId =
			models !== undefined && ownProperty(models, rawDefaultModel) !== undefined
				? rawDefaultModel
				: rawDefaultModel.startsWith(prefix)
					? rawDefaultModel.slice(prefix.length)
					: rawDefaultModel
		if (!isValidModelId(wireModelId) || prefix.length + wireModelId.length > MAX_MODEL_ID_LENGTH) {
			throw new CustomProviderConfigError(
				`Custom provider "${id}" "default_model" must resolve to a non-empty model ID of at most ${MAX_MODEL_ID_LENGTH} total characters including "${prefix}".`,
			)
		}
		defaultModel = `${prefix}${wireModelId}`
	} else if (models !== undefined) {
		const firstDeclared = Object.keys(models)[0]
		if (firstDeclared !== undefined) {
			defaultModel = `${id}/${firstDeclared}`
		}
	}

	return {
		id,
		name,
		source: "custom",
		...(defaultModel === undefined ? {} : { defaultModel }),
		defaultFormat: format,
		formats: [format],
		baseUrl,
		auth,
		...(headers === undefined ? {} : { headers }),
		...(secretHeaders === undefined ? {} : { secretHeaders }),
		resolveBareModelIds: false,
		allowUnlistedModels: true,
		...(modelDefaults === undefined ? {} : { modelDefaults }),
		...(models === undefined ? {} : { models }),
	}
}

export interface ParseCustomProvidersOptions {
	readonly allowLoopbackHttp?: boolean
	readonly minContextWindow?: number
}

/**
 * Parses and validates a non-secret JSON provider manifest (from `CHECKFU_PROVIDERS`).
 * Accepts either a JSON object keyed by provider ID (`{ "xai": { ... } }`) or a JSON
 * array of provider objects (`[{ "id": "xai", ... }]`).
 *
 * Inline secrets (`api_key`, `token`, `secret`, auth headers in plain `headers`) and
 * reserved platform env var references (`CHECKFU_*`, `ALCHEMY_*`, `CLOUDFLARE_API_KEY`,
 * `CLOUDFLARE_API_TOKEN`) are refused fail-closed.
 */
export const parseCustomProvidersManifest = (
	raw: string,
	options?: ParseCustomProvidersOptions,
): ReadonlyArray<ProviderSpec> => {
	const trimmed = raw.trim()
	if (trimmed.length === 0) {
		return []
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(trimmed)
	} catch (error) {
		throw new CustomProviderConfigError(formatSafeJsonParseError(CUSTOM_PROVIDERS_ENV, error))
	}
	assertNoDuplicateJsonKeys(trimmed, CUSTOM_PROVIDERS_ENV)
	const allowLoopbackHttp = options?.allowLoopbackHttp ?? false
	const minContextWindow = options?.minContextWindow ?? DEFAULT_MIN_CONTEXT_WINDOW
	const seenIds = new Set<string>()
	const specs: Array<ProviderSpec> = []

	if (Array.isArray(parsed)) {
		for (let i = 0; i < parsed.length; i += 1) {
			const itemFields = toObjectMap(parsed[i])
			if (itemFields === null) {
				throw new CustomProviderConfigError(`${CUSTOM_PROVIDERS_ENV}[${i}] must be a JSON object.`)
			}
			const rawId = itemFields.get("id")
			if (typeof rawId !== "string" || rawId.trim().length === 0) {
				throw new CustomProviderConfigError(
					`${CUSTOM_PROVIDERS_ENV}[${i}] requires a non-empty string "id".`,
				)
			}
			specs.push(
				parseProviderEntry(rawId.trim(), itemFields, {
					allowLoopbackHttp,
					minContextWindow,
					seenIds,
				}),
			)
		}
		return specs
	}

	const rootMap = toObjectMap(parsed)
	if (rootMap !== null) {
		for (const [id, entry] of rootMap.entries()) {
			const entryFields = toObjectMap(entry)
			if (entryFields === null) {
				throw new CustomProviderConfigError(
					`Custom provider "${id}" in ${CUSTOM_PROVIDERS_ENV} must be a JSON object.`,
				)
			}
			const nestedId = entryFields.get("id")
			if (nestedId !== undefined && nestedId !== id) {
				throw new CustomProviderConfigError(
					`Custom provider "${id}" has a mismatched nested "id" field.`,
				)
			}
			specs.push(
				parseProviderEntry(id, entryFields, {
					allowLoopbackHttp,
					minContextWindow,
					seenIds,
				}),
			)
		}
		return specs
	}

	throw new CustomProviderConfigError(
		`${CUSTOM_PROVIDERS_ENV} must be a JSON object keyed by provider ID or a JSON array of provider objects.`,
	)
}
