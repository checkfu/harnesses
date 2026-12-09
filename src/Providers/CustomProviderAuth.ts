import {
	FORBIDDEN_INLINE_SECRET_KEYS,
	isValidHeaderValue,
	validateEnvVarName,
	validateHeaderName,
} from "./CustomProviderCredentials.ts"
import { CustomProviderConfigError, toObjectMap } from "./CustomProviderJson.ts"
import type { ProviderAuthSpec, WireFormat } from "./Types.ts"

export const parseStaticHeaders = (
	value: unknown,
	providerId: string,
): Readonly<Record<string, string>> | undefined => {
	if (value === undefined) {
		return undefined
	}
	const map = toObjectMap(value)
	if (map === null) {
		throw new CustomProviderConfigError(
			`Custom provider "${providerId}" "headers" must be a JSON object of string values.`,
		)
	}
	const entries: Array<readonly [string, string]> = []
	const seenLower = new Set<string>()
	for (const [headerName, headerValue] of map.entries()) {
		validateHeaderName(headerName, providerId, "headers")
		const lower = headerName.toLowerCase()
		if (seenLower.has(lower)) {
			throw new CustomProviderConfigError(
				`Duplicate header "${headerName}" in custom provider "${providerId}" "headers" (HTTP headers are case-insensitive).`,
			)
		}
		seenLower.add(lower)
		if (typeof headerValue !== "string" || !isValidHeaderValue(headerValue)) {
			throw new CustomProviderConfigError(
				`Custom provider "${providerId}" header "${headerName}" must be a valid HTTP header value containing only printable ASCII characters.`,
			)
		}
		entries.push([headerName, headerValue])
	}
	return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

export const parseSecretHeaders = (
	value: unknown,
	providerId: string,
): Readonly<Record<string, string>> | undefined => {
	if (value === undefined) {
		return undefined
	}
	const map = toObjectMap(value)
	if (map === null) {
		throw new CustomProviderConfigError(
			`Custom provider "${providerId}" "secret_headers" must be a JSON object mapping header names to environment variable names.`,
		)
	}
	const entries: Array<readonly [string, string]> = []
	const seenLower = new Set<string>()
	for (const [headerName, envVar] of map.entries()) {
		validateHeaderName(headerName, providerId, "secret_headers")
		const lower = headerName.toLowerCase()
		if (seenLower.has(lower)) {
			throw new CustomProviderConfigError(
				`Duplicate header "${headerName}" in custom provider "${providerId}" "secret_headers" (HTTP headers are case-insensitive).`,
			)
		}
		seenLower.add(lower)
		const validEnv = validateEnvVarName(
			envVar,
			`custom provider "${providerId}" secret_headers["${headerName}"]`,
		)
		entries.push([headerName, validEnv])
	}
	return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

export const validateHeaderConflicts = (
	providerId: string,
	auth: ProviderAuthSpec,
	headers: Readonly<Record<string, string>> | undefined,
	secretHeaders: Readonly<Record<string, string>> | undefined,
): void => {
	const primaryAuthHeader =
		auth.kind === "api_key_header"
			? auth.header
			: auth.kind === "bearer"
				? "Authorization"
				: undefined
	const primaryAuthLower = primaryAuthHeader?.toLowerCase()

	const secretHeaderLower = new Set<string>()
	if (secretHeaders !== undefined) {
		for (const headerName of Object.keys(secretHeaders)) {
			const lower = headerName.toLowerCase()
			if (primaryAuthLower !== undefined && lower === primaryAuthLower) {
				throw new CustomProviderConfigError(
					`Header "${headerName}" in custom provider "${providerId}" "secret_headers" conflicts with auth header "${primaryAuthHeader}".`,
				)
			}
			secretHeaderLower.add(lower)
		}
	}

	if (headers !== undefined) {
		for (const headerName of Object.keys(headers)) {
			const lower = headerName.toLowerCase()
			if (primaryAuthLower !== undefined && lower === primaryAuthLower) {
				throw new CustomProviderConfigError(
					`Header "${headerName}" cannot appear in both non-secret "headers" and auth header "${primaryAuthHeader}" for custom provider "${providerId}".`,
				)
			}
			if (secretHeaderLower.has(lower)) {
				throw new CustomProviderConfigError(
					`Header "${headerName}" cannot appear in both non-secret "headers" and "secret_headers" for custom provider "${providerId}".`,
				)
			}
		}
	}
}

export const parseAuth = (
	fields: ReadonlyMap<string, unknown>,
	providerId: string,
	providerName: string,
	format: WireFormat,
): ProviderAuthSpec => {
	const rawAuth = fields.get("auth")
	const rawApiKeyEnv = fields.get("api_key_env")
	if (rawAuth !== undefined && rawApiKeyEnv !== undefined) {
		throw new CustomProviderConfigError(
			`Custom provider "${providerId}" cannot specify both "auth" and "api_key_env".`,
		)
	}
	if (rawApiKeyEnv !== undefined) {
		const env = validateEnvVarName(rawApiKeyEnv, `custom provider "${providerId}" api_key_env`)
		return format === "anthropic-messages"
			? {
					kind: "api_key_header",
					header: "x-api-key",
					env,
					label: `${providerName} API key`,
				}
			: {
					kind: "bearer",
					env,
					label: `${providerName} API key`,
				}
	}
	if (rawAuth === undefined) {
		throw new CustomProviderConfigError(
			`Custom provider "${providerId}" must specify "api_key_env" or "auth" (use { "type": "none" } for unauthenticated endpoints).`,
		)
	}
	const authFields = toObjectMap(rawAuth)
	if (authFields === null) {
		throw new CustomProviderConfigError(
			`Custom provider "${providerId}" "auth" must be a JSON object.`,
		)
	}
	for (const key of authFields.keys()) {
		if (FORBIDDEN_INLINE_SECRET_KEYS.has(key)) {
			throw new CustomProviderConfigError(
				`Custom provider "${providerId}" auth must not contain inline secret "${key}". Reference an environment variable via "env" instead.`,
			)
		}
	}
	const authType = authFields.get("type")
	if (authType === "none") {
		for (const key of authFields.keys()) {
			if (key !== "type") {
				throw new CustomProviderConfigError(
					`Custom provider "${providerId}" auth with type "none" does not accept "${key}".`,
				)
			}
		}
		return { kind: "none" }
	}
	if (authType === "bearer") {
		for (const key of authFields.keys()) {
			if (key !== "type" && key !== "env") {
				throw new CustomProviderConfigError(
					`Custom provider "${providerId}" auth with type "bearer" does not accept "${key}".`,
				)
			}
		}
		const env = validateEnvVarName(
			authFields.get("env"),
			`custom provider "${providerId}" auth.env`,
		)
		return { kind: "bearer", env, label: `${providerName} API key` }
	}
	if (authType === "api_key_header") {
		for (const key of authFields.keys()) {
			if (key !== "type" && key !== "header" && key !== "env") {
				throw new CustomProviderConfigError(
					`Custom provider "${providerId}" auth with type "api_key_header" does not accept "${key}".`,
				)
			}
		}
		const rawHeader = authFields.get("header")
		if (typeof rawHeader !== "string" || rawHeader.trim().length === 0) {
			throw new CustomProviderConfigError(
				`Custom provider "${providerId}" auth with type "api_key_header" requires a non-empty "header".`,
			)
		}
		const header = validateHeaderName(rawHeader.trim(), providerId, "auth.header")
		const env = validateEnvVarName(
			authFields.get("env"),
			`custom provider "${providerId}" auth.env`,
		)
		return { kind: "api_key_header", header, env, label: `${providerName} API key` }
	}
	throw new CustomProviderConfigError(
		`Custom provider "${providerId}" has an unsupported "auth.type". Expected "bearer", "api_key_header", or "none".`,
	)
}
