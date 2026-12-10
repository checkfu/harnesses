import type { ProviderAuth, ProviderHeaders } from "@earendil-works/pi-ai"
import { CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL } from "@earendil-works/pi-ai/api/cloudflare-ai-binding"
import { resolveCloudflareGatewayAuthMode } from "./Providers.ts"
import { ownProperty } from "./Types.ts"
import type { ProviderRuntimeConfig, ProviderSpec, WireFormat } from "./Types.ts"

export const PLACEHOLDER_SDK_API_KEY = "sk-unused"

export const EMPTY_AUTH_CONTEXT = {
	env: () => Promise.resolve(undefined),
	fileExists: () => Promise.resolve(false),
} as const

const composeAuthHeaders = (
	suppressedDefaults: ReadonlyArray<string>,
	extraHeaders: ProviderHeaders | undefined,
	primaryHeaders?: ReadonlyArray<readonly [string, string]>,
): ProviderHeaders | undefined => {
	const byLower = new Map<string, readonly [string, string | null]>()
	for (const headerName of suppressedDefaults) {
		byLower.set(headerName.toLowerCase(), [headerName, null])
	}
	if (extraHeaders !== undefined) {
		for (const [headerName, headerValue] of Object.entries(extraHeaders)) {
			byLower.set(headerName.toLowerCase(), [headerName, headerValue])
		}
	}
	if (primaryHeaders !== undefined) {
		for (const [headerName, headerValue] of primaryHeaders) {
			byLower.set(headerName.toLowerCase(), [headerName, headerValue])
		}
	}
	return byLower.size === 0 ? undefined : Object.fromEntries(byLower.values())
}

interface AuthEnvLookupContext {
	readonly env: (key: string) => Promise<string | undefined>
}

interface AuthCredentialLookup {
	readonly key?: string
	readonly env?: Readonly<Record<string, string>>
}

interface ResolvedAuthEnvValue {
	readonly value: string
	readonly fromExplicitCredential: boolean
}

const resolveAuthEnvValue = async (
	envName: string,
	config: ProviderRuntimeConfig,
	ctx: AuthEnvLookupContext,
	credential: AuthCredentialLookup | undefined,
	signal: AbortSignal,
	options?: { readonly isApiKey?: boolean; readonly trim?: boolean },
): Promise<ResolvedAuthEnvValue | undefined> => {
	const normalize = (raw: string | undefined): string | undefined => {
		if (raw === undefined) {
			return undefined
		}
		const trimmed = raw.trim()
		if (trimmed.length === 0) {
			return undefined
		}
		return options?.trim ? trimmed : raw
	}
	if (options?.isApiKey) {
		const explicitKey = normalize(credential?.key)
		if (explicitKey !== undefined) {
			return { value: explicitKey, fromExplicitCredential: true }
		}
	}
	const credEnv = normalize(ownProperty(credential?.env, envName))
	if (credEnv !== undefined) {
		return { value: credEnv, fromExplicitCredential: false }
	}
	signal.throwIfAborted()
	const ctxEnv = normalize(await ctx.env(envName))
	signal.throwIfAborted()
	if (ctxEnv !== undefined) {
		return { value: ctxEnv, fromExplicitCredential: false }
	}
	const configEnv = normalize(ownProperty(config.env, envName))
	if (configEnv !== undefined) {
		return { value: configEnv, fromExplicitCredential: false }
	}
	return undefined
}

const resolveSecretHeaders = async (
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
	ctx: AuthEnvLookupContext,
	credential: AuthCredentialLookup | undefined,
	signal: AbortSignal,
): Promise<ProviderHeaders | undefined> => {
	const staticHeaders = spec.headers
	const secretHeaders = spec.secretHeaders
	if (staticHeaders === undefined && secretHeaders === undefined) {
		return undefined
	}
	const byLower = new Map<string, readonly [string, string | null]>()
	if (staticHeaders !== undefined) {
		for (const [headerName, headerValue] of Object.entries(staticHeaders)) {
			byLower.set(headerName.toLowerCase(), [headerName, headerValue])
		}
	}
	if (secretHeaders !== undefined) {
		for (const [headerName, envName] of Object.entries(secretHeaders)) {
			const resolved = await resolveAuthEnvValue(envName, config, ctx, credential, signal)
			if (resolved === undefined) {
				return undefined
			}
			byLower.set(headerName.toLowerCase(), [headerName, resolved.value])
		}
	}
	return Object.fromEntries(byLower.values())
}

/** Whether the wire format can authenticate with this header alone. */
export const codecAcceptsHeaderOnlyAuth = (format: WireFormat, headerName: string): boolean => {
	const lower = headerName.toLowerCase()
	if (lower === "authorization" || lower === "cf-aig-authorization") {
		return true
	}
	return format === "anthropic-messages" && lower === "x-api-key"
}

export const getActiveHeader = (
	headers: ProviderHeaders | undefined,
	lowerHeaderName: string,
): string | undefined => {
	if (headers === undefined) {
		return undefined
	}
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() === lowerHeaderName) {
			return typeof value === "string" && value.length > 0 ? value : undefined
		}
	}
	return undefined
}

export const hasActiveHeader = (
	headers: ProviderHeaders | undefined,
	lowerHeaderName: string,
): boolean => getActiveHeader(headers, lowerHeaderName) !== undefined

export const buildProviderAuth = (
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
): ProviderAuth => {
	const authSpec = spec.auth
	switch (authSpec.kind) {
		case "none":
			return {
				apiKey: {
					name: spec.name,
					login: () =>
						Promise.reject(new Error(`Interactive login is not supported for ${spec.name}.`)),
					resolve: async ({ ctx, credential, signal }) => {
						signal.throwIfAborted()
						const extraHeaders = await resolveSecretHeaders(spec, config, ctx, credential, signal)
						if (spec.secretHeaders !== undefined && extraHeaders === undefined) {
							return undefined
						}
						const headers = composeAuthHeaders(["Authorization", "x-api-key"], extraHeaders)
						return {
							auth: {
								apiKey: PLACEHOLDER_SDK_API_KEY,
								...(headers === undefined ? {} : { headers }),
							},
							source: spec.id,
						}
					},
				},
			}
		case "bearer":
			return {
				apiKey: {
					name: authSpec.label,
					login: () =>
						Promise.reject(new Error(`Interactive login is not supported for ${authSpec.label}.`)),
					resolve: async ({ ctx, credential, signal }) => {
						signal.throwIfAborted()
						if (config.managedProviderFetch?.(spec.id) !== undefined) {
							return { auth: { apiKey: PLACEHOLDER_SDK_API_KEY }, source: "provider credential" }
						}
						const resolvedKey = await resolveAuthEnvValue(
							authSpec.env,
							config,
							ctx,
							credential,
							signal,
							{ isApiKey: true },
						)
						if (resolvedKey === undefined) {
							return undefined
						}
						const extraHeaders = await resolveSecretHeaders(spec, config, ctx, credential, signal)
						if (spec.secretHeaders !== undefined && extraHeaders === undefined) {
							return undefined
						}
						const apiKey = resolvedKey.value
						const source = resolvedKey.fromExplicitCredential ? "explicit credential" : authSpec.env
						if (spec.source === "custom") {
							const headers = composeAuthHeaders(["x-api-key"], extraHeaders, [
								["Authorization", `Bearer ${apiKey}`],
							])
							return {
								auth: headers === undefined ? {} : { headers },
								source,
							}
						}
						const headers = composeAuthHeaders([], extraHeaders)
						return {
							auth: {
								apiKey,
								...(headers === undefined ? {} : { headers }),
							},
							source,
						}
					},
				},
			}
		case "api_key_header":
			return {
				apiKey: {
					name: authSpec.label,
					login: () =>
						Promise.reject(new Error(`Interactive login is not supported for ${authSpec.label}.`)),
					resolve: async ({ ctx, credential, signal }) => {
						signal.throwIfAborted()
						if (config.managedProviderFetch?.(spec.id) !== undefined) {
							return { auth: { apiKey: PLACEHOLDER_SDK_API_KEY }, source: "provider credential" }
						}
						const resolvedKey = await resolveAuthEnvValue(
							authSpec.env,
							config,
							ctx,
							credential,
							signal,
							{ isApiKey: true },
						)
						if (resolvedKey === undefined) {
							return undefined
						}
						const extraHeaders = await resolveSecretHeaders(spec, config, ctx, credential, signal)
						if (spec.secretHeaders !== undefined && extraHeaders === undefined) {
							return undefined
						}
						const apiKey = resolvedKey.value
						const source = resolvedKey.fromExplicitCredential ? "explicit credential" : authSpec.env
						const isBuiltinAnthropicDefault =
							spec.source === "builtin" &&
							spec.defaultFormat === "anthropic-messages" &&
							authSpec.header.toLowerCase() === "x-api-key"
						if (isBuiltinAnthropicDefault) {
							const headers = composeAuthHeaders([], extraHeaders)
							return {
								auth: {
									apiKey,
									...(headers === undefined ? {} : { headers }),
								},
								source,
							}
						}
						const headers = composeAuthHeaders(["Authorization", "x-api-key"], extraHeaders, [
							[authSpec.header, apiKey],
						])
						const needsPlaceholderKey = !codecAcceptsHeaderOnlyAuth(
							spec.defaultFormat,
							authSpec.header,
						)
						return {
							auth: {
								...(needsPlaceholderKey ? { apiKey: PLACEHOLDER_SDK_API_KEY } : {}),
								...(headers === undefined ? {} : { headers }),
							},
							source,
						}
					},
				},
			}
		case "cloudflare_ai_gateway":
			return {
				apiKey: {
					name: "Cloudflare AI Gateway",
					login: () =>
						Promise.reject(
							new Error("Interactive login is not supported for Cloudflare AI Gateway."),
						),
					resolve: async ({ ctx, credential, signal }) => {
						signal.throwIfAborted()
						const gatewayId = (
							await resolveAuthEnvValue(authSpec.gatewayIdEnv, config, ctx, credential, signal, {
								trim: true,
							})
						)?.value
						if (gatewayId === undefined) {
							return undefined
						}
						const resolvedKey = await resolveAuthEnvValue(
							authSpec.apiKeyEnv,
							config,
							ctx,
							credential,
							signal,
							{ isApiKey: true, trim: true },
						)
						const accountId = (
							await resolveAuthEnvValue(authSpec.accountIdEnv, config, ctx, credential, signal, {
								trim: true,
							})
						)?.value
						const gatewayAuth = resolveCloudflareGatewayAuthMode({
							hasGatewayId: gatewayId !== undefined,
							hasAccountId: accountId !== undefined,
							hasApiKey: resolvedKey !== undefined,
							hasBinding: typeof config.aiBinding?.fetch === "function",
							gatewayIdEnv: authSpec.gatewayIdEnv,
							accountIdEnv: authSpec.accountIdEnv,
							apiKeyEnv: authSpec.apiKeyEnv,
						})
						if (
							gatewayAuth.mode === "https" &&
							resolvedKey !== undefined &&
							accountId !== undefined
						) {
							const extraHeaders = await resolveSecretHeaders(spec, config, ctx, credential, signal)
							if (spec.secretHeaders !== undefined && extraHeaders === undefined) {
								return undefined
							}
							const headers = composeAuthHeaders(["Authorization", "x-api-key"], extraHeaders, [
								["cf-aig-authorization", `Bearer ${resolvedKey.value}`],
							])
							return {
								auth: headers === undefined ? {} : { headers },
								env: {
									[authSpec.accountIdEnv]: accountId,
									[authSpec.gatewayIdEnv]: gatewayId,
								},
								source: resolvedKey.fromExplicitCredential
									? "explicit credential"
									: authSpec.apiKeyEnv,
							}
						}
						if (gatewayAuth.mode === "binding") {
							const extraHeaders = await resolveSecretHeaders(spec, config, ctx, credential, signal)
							if (spec.secretHeaders !== undefined && extraHeaders === undefined) {
								return undefined
							}
							const headers = composeAuthHeaders(["Authorization", "x-api-key"], extraHeaders, [
								["cf-aig-authorization", `Bearer ${CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL}`],
							])
							return {
								auth: headers === undefined ? {} : { headers },
								env: { [authSpec.gatewayIdEnv]: gatewayId },
								source: "cloudflare-ai-binding",
							}
						}
						return undefined
					},
				},
			}
		case "cloudflare_workers_ai":
			return {
				apiKey: {
					name: "Cloudflare Workers AI",
					login: () =>
						Promise.reject(
							new Error("Interactive login is not supported for Cloudflare Workers AI."),
						),
					resolve: async ({ ctx, credential, signal }) => {
						signal.throwIfAborted()
						const resolvedKey = await resolveAuthEnvValue(
							authSpec.apiKeyEnv,
							config,
							ctx,
							credential,
							signal,
							{ isApiKey: true, trim: true },
						)
						const accountId = (
							await resolveAuthEnvValue(authSpec.accountIdEnv, config, ctx, credential, signal, {
								trim: true,
							})
						)?.value
						if (resolvedKey === undefined || accountId === undefined) {
							return undefined
						}
						const extraHeaders = await resolveSecretHeaders(spec, config, ctx, credential, signal)
						if (spec.secretHeaders !== undefined && extraHeaders === undefined) {
							return undefined
						}
						const headers =
							extraHeaders === undefined
								? undefined
								: composeAuthHeaders([], extraHeaders, [
										["Authorization", `Bearer ${resolvedKey.value}`],
									])
						return {
							auth: {
								apiKey: resolvedKey.value,
								...(headers === undefined ? {} : { headers }),
							},
							env: { [authSpec.accountIdEnv]: accountId },
							source: resolvedKey.fromExplicitCredential
								? "explicit credential"
								: authSpec.apiKeyEnv,
						}
					},
				},
			}
	}
}
