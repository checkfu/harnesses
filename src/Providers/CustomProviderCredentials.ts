import {
	CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES,
	CUSTOM_PROVIDER_SECRET_ENV_PREFIX,
	CustomProviderConfigError,
	utf8ByteLength,
} from "./CustomProviderJson.ts"
import { checkProviderCredentials, providerRequiredSecretEnvs } from "./Providers.ts"
import { ownProperty } from "./Types.ts"
import type { ProviderSpec } from "./Types.ts"

const ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/
const CUSTOM_PROVIDER_SECRET_ENV_PATTERN = /^CHECKFU_PROVIDER_SECRET_[A-Z0-9][A-Z0-9_]{0,103}$/
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const SENDABLE_BEARER_TOKEN_PATTERN = /^[!-~]+$/

export const FORBIDDEN_INLINE_SECRET_KEYS = new Set([
	"api_key",
	"apiKey",
	"token",
	"secret",
	"password",
	"bearer",
])

const DISALLOWED_CUSTOM_HEADERS = new Set([
	"host",
	"content-length",
	"transfer-encoding",
	"connection",
	"keep-alive",
	"upgrade",
	"te",
	"trailer",
	"proxy-authorization",
])

const SECRET_ONLY_HEADERS = new Set([
	"authorization",
	"cookie",
	"cf-aig-authorization",
	"cf-access-client-secret",
	"cf-access-jwt-assertion",
	"api-key",
	"x-api-key",
	"x-api-token",
	"x-api-secret",
	"x-auth-token",
	"x-access-token",
	"x-secret-key",
	"x-goog-api-key",
	"x-openai-api-key",
	"x-anthropic-api-key",
	"ocp-apim-subscription-key",
	"x-functions-key",
	"x-amz-security-token",
])

const CREDENTIAL_HEADER_PATTERN =
	/(?:^|-)(?:auth|authorization|key|api-?key|token|secret|password|passwd|credential|credentials|cookie|session|jwt|bearer|signature|private-?key)(?:-|$)|(?:api|access|auth|secret|private|pass|client|subscription)(?:key|token|secret)(?:-|$)/i

/**
 * Returns true when `name` is inside the explicit custom-provider secret
 * namespace (`CHECKFU_PROVIDER_SECRET_<NAME>`). Requiring a dedicated namespace
 * ensures custom manifests can never capture unrelated deployment, CI, platform,
 * Worker binding (`AI`), or built-in provider environment variables.
 */
export const isCustomProviderSecretEnv = (name: string): boolean =>
	CUSTOM_PROVIDER_SECRET_ENV_PATTERN.test(name)

export const usesLoopbackHttpBaseUrl = (spec: ProviderSpec): boolean =>
	spec.baseUrl !== undefined && spec.baseUrl.startsWith("http://")

export const validateEnvVarName = (value: unknown, contextLabel: string): string => {
	if (typeof value !== "string" || !ENV_VAR_NAME_PATTERN.test(value)) {
		throw new CustomProviderConfigError(
			`Invalid ${contextLabel}: expected an uppercase environment variable name starting with "${CUSTOM_PROVIDER_SECRET_ENV_PREFIX}".`,
		)
	}
	if (!isCustomProviderSecretEnv(value)) {
		throw new CustomProviderConfigError(
			`Disallowed environment variable in ${contextLabel}: custom provider secrets must use the "${CUSTOM_PROVIDER_SECRET_ENV_PREFIX}" prefix so unrelated deployment or built-in credentials cannot be referenced.`,
		)
	}
	return value
}

export const validateHeaderName = (
	name: string,
	providerId: string,
	kind: "headers" | "secret_headers" | "auth.header",
): string => {
	if (!HEADER_NAME_PATTERN.test(name)) {
		throw new CustomProviderConfigError(
			`Invalid header name in custom provider "${providerId}" ${kind}.`,
		)
	}
	const lower = name.toLowerCase()
	if (DISALLOWED_CUSTOM_HEADERS.has(lower)) {
		throw new CustomProviderConfigError(
			`Header "${name}" cannot be overridden in custom provider "${providerId}" ${kind}.`,
		)
	}
	const normalizedCredentialHeader = lower.replaceAll(/[-_.]+/g, "-")
	if (
		kind === "headers" &&
		(SECRET_ONLY_HEADERS.has(normalizedCredentialHeader) ||
			CREDENTIAL_HEADER_PATTERN.test(normalizedCredentialHeader))
	) {
		throw new CustomProviderConfigError(
			`Credential header "${name}" cannot be placed in non-secret "headers" for custom provider "${providerId}". Use "auth" or "secret_headers" instead.`,
		)
	}
	return name
}

export const isValidHeaderValue = (value: string): boolean => {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i)
		if (code !== 0x09 && (code < 0x20 || code > 0x7e)) {
			return false
		}
	}
	return true
}

const isSendableBearerToken = (value: string): boolean => SENDABLE_BEARER_TOKEN_PATTERN.test(value)

export interface CustomProviderCredentialsValidationResult {
	readonly ok: boolean
	readonly invalidCredentialErrors: ReadonlyArray<string>
	readonly missingCredentialErrors: ReadonlyArray<string>
}

/**
 * Validates raw header values. Supply the host's secret encoder when its
 * deployed bindings wrap values before applying Cloudflare's byte limit.
 */
export const validateCustomProviderCredentials = (
	customProviders: ReadonlyArray<ProviderSpec>,
	env: Readonly<Record<string, string | undefined>>,
	encodeSecret?: (value: string) => string,
): CustomProviderCredentialsValidationResult => {
	const bearerSecretEnvs = new Set(
		customProviders.flatMap((custom) => (custom.auth.kind === "bearer" ? [custom.auth.env] : [])),
	)
	const invalidCredentialErrors: Array<string> = []
	for (const secretEnv of providerRequiredSecretEnvs(customProviders)) {
		const value = ownProperty(env, secretEnv)
		if (value === undefined || value.trim().length === 0) {
			continue
		}
		if (bearerSecretEnvs.has(secretEnv)) {
			if (!isSendableBearerToken(value)) {
				invalidCredentialErrors.push(
					`${secretEnv} cannot be sent in an HTTP header: it must be printable ASCII with no spaces or line breaks.`,
				)
				continue
			}
		} else if (value !== value.trim() || !isValidHeaderValue(value)) {
			invalidCredentialErrors.push(
				`${secretEnv} cannot be sent in an HTTP header: it must contain only printable ASCII characters with no line breaks or leading/trailing whitespace.`,
			)
			continue
		}
		const bytes = utf8ByteLength(encodeSecret?.(value) ?? value)
		if (bytes > CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES) {
			const verb = encodeSecret === undefined ? "is" : "encodes to"
			invalidCredentialErrors.push(
				`${secretEnv} ${verb} ${bytes} UTF-8 bytes, exceeding Cloudflare Workers' ${CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES}-byte secret limit.`,
			)
		}
	}

	const missingCredentialErrors: Array<string> = []
	for (const custom of customProviders) {
		const check = checkProviderCredentials(custom, { env })
		if (!check.ok) {
			missingCredentialErrors.push(check.message)
		}
	}

	return {
		ok: invalidCredentialErrors.length === 0 && missingCredentialErrors.length === 0,
		invalidCredentialErrors,
		missingCredentialErrors,
	}
}

export const assertValidCustomProviderCredentials = (
	customProviders: ReadonlyArray<ProviderSpec>,
	env: Readonly<Record<string, string | undefined>>,
	encodeSecret?: (value: string) => string,
): void => {
	if (customProviders.length === 0) {
		return
	}
	const result = validateCustomProviderCredentials(customProviders, env, encodeSecret)
	if (result.invalidCredentialErrors.length > 0) {
		throw new CustomProviderConfigError(result.invalidCredentialErrors.join(" "))
	}
	if (result.missingCredentialErrors.length > 0) {
		throw new CustomProviderConfigError(result.missingCredentialErrors.join(" "))
	}
}
