import { parseLoopbackBaseUrl, parsePinnedProviderBaseUrl } from "./Fetch.ts"
import type { ModelRoute } from "./ModelResolution.ts"
import {
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_CLOUDFLARE_AI_GATEWAY_BINDING_ROOT,
	DEFAULT_CLOUDFLARE_AI_GATEWAY_HTTPS_ROOT,
	DEFAULT_CLOUDFLARE_WORKERS_AI_BASE_ROOT,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL,
	DEFAULT_OPENROUTER_BASE_URL,
	assertValidProviderSpec,
	isCatalogOnlyProviderSpec,
	resolveCloudflareGatewayAuthMode,
} from "./Providers.ts"
import { ownProperty } from "./Types.ts"
import type { ProviderRuntimeConfig, ProviderSpec, WireFormat } from "./Types.ts"
import type { WireFormatOptions } from "./WireFormats.ts"

const CANONICAL_OPENAI_ORIGIN = new URL(DEFAULT_OPENAI_BASE_URL).origin
const CANONICAL_ANTHROPIC_ORIGIN = new URL(DEFAULT_ANTHROPIC_BASE_URL).origin

export const trimmedEnv = (
	env: Readonly<Record<string, string | undefined>> | undefined,
	name: string,
): string | undefined => {
	const value = ownProperty(env, name)?.trim()
	return value !== undefined && value.length > 0 ? value : undefined
}

export const resolveBaseUrlOverride = (
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
): string | undefined => {
	const override = ownProperty(config.baseUrlOverrides, spec.id)
	return override !== undefined && override !== null
		? parseLoopbackBaseUrl(override, `${spec.id} base URL`)
		: undefined
}

export const cloudflareGatewayHttpsRoot = (accountId?: string, gatewayId?: string): string => {
	const account =
		accountId === undefined ? "{CLOUDFLARE_ACCOUNT_ID}" : encodeURIComponent(accountId)
	const gateway =
		gatewayId === undefined ? "{CLOUDFLARE_GATEWAY_ID}" : encodeURIComponent(gatewayId)
	return `${DEFAULT_CLOUDFLARE_AI_GATEWAY_HTTPS_ROOT}/${account}/${gateway}`
}

export const cloudflareGatewayBindingRoot = (gatewayId: string): string =>
	`${DEFAULT_CLOUDFLARE_AI_GATEWAY_BINDING_ROOT}/${encodeURIComponent(gatewayId)}`

export const cloudflareWorkersAiRoot = (accountId?: string): string => {
	const account =
		accountId === undefined ? "{CLOUDFLARE_ACCOUNT_ID}" : encodeURIComponent(accountId)
	return `${DEFAULT_CLOUDFLARE_WORKERS_AI_BASE_ROOT}/${account}/ai/v1`
}

export interface CloudflareGatewayTransport {
	readonly mode: "override" | "https" | "binding" | "placeholder"
	readonly root: string
}

export const resolveCloudflareGatewayTransport = (
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
): CloudflareGatewayTransport => {
	const override = resolveBaseUrlOverride(spec, config)
	if (override !== undefined) {
		return { mode: "override", root: override }
	}
	if (spec.auth.kind !== "cloudflare_ai_gateway") {
		return {
			mode: "placeholder",
			root: cloudflareGatewayHttpsRoot(),
		}
	}
	const apiKey = trimmedEnv(config.env, spec.auth.apiKeyEnv)
	const accountId = trimmedEnv(config.env, spec.auth.accountIdEnv)
	const gatewayId = trimmedEnv(config.env, spec.auth.gatewayIdEnv)
	const gatewayAuth = resolveCloudflareGatewayAuthMode({
		hasGatewayId: gatewayId !== undefined,
		hasAccountId: accountId !== undefined,
		hasApiKey: apiKey !== undefined,
		hasBinding: typeof config.aiBinding?.fetch === "function",
		gatewayIdEnv: spec.auth.gatewayIdEnv,
		accountIdEnv: spec.auth.accountIdEnv,
		apiKeyEnv: spec.auth.apiKeyEnv,
	})
	if (gatewayAuth.mode === "https" && accountId !== undefined && gatewayId !== undefined) {
		return {
			mode: "https",
			root: cloudflareGatewayHttpsRoot(accountId, gatewayId),
		}
	}
	if (gatewayAuth.mode === "binding" && gatewayId !== undefined) {
		return {
			mode: "binding",
			root: cloudflareGatewayBindingRoot(gatewayId),
		}
	}
	return {
		mode: "placeholder",
		root: cloudflareGatewayHttpsRoot(accountId, gatewayId),
	}
}

const resolveCloudflareWorkersAiBaseUrl = (
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
): string => {
	const override = resolveBaseUrlOverride(spec, config)
	if (override !== undefined) {
		return override
	}
	const accountId =
		spec.auth.kind === "cloudflare_workers_ai"
			? trimmedEnv(config.env, spec.auth.accountIdEnv)
			: undefined
	return cloudflareWorkersAiRoot(accountId)
}

export const gatewaySuffixForFormat = (
	format: WireFormat,
): "/anthropic" | "/openai" | "/compat" => {
	switch (format) {
		case "anthropic-messages":
			return "/anthropic"
		case "openai-responses":
			return "/openai"
		case "openai-completions":
			return "/compat"
	}
}

export const resolveProviderBaseUrl = (
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
): string => {
	if (spec.auth.kind === "cloudflare_ai_gateway") {
		return `${resolveCloudflareGatewayTransport(spec, config).root}${gatewaySuffixForFormat(spec.defaultFormat)}`
	}
	if (spec.auth.kind === "cloudflare_workers_ai") {
		return resolveCloudflareWorkersAiBaseUrl(spec, config)
	}
	const override = resolveBaseUrlOverride(spec, config)
	if (override !== undefined) {
		return override
	}
	return parsePinnedProviderBaseUrl(spec.baseUrl, `provider "${spec.id}" baseUrl`).baseUrl
}

export const resolveRouteBaseUrl = (
	spec: ProviderSpec,
	route: ModelRoute,
	config: ProviderRuntimeConfig,
): string => {
	switch (route) {
		case "openrouter-anthropic": {
			const effective =
				resolveBaseUrlOverride(spec, config) ??
				parsePinnedProviderBaseUrl(
					spec.baseUrl ?? DEFAULT_OPENROUTER_BASE_URL,
					`provider "${spec.id}" baseUrl`,
				).baseUrl
			return effective === DEFAULT_OPENROUTER_BASE_URL
				? DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL
				: effective.replace(/\/v1$/, "")
		}
		case "openrouter-completions":
			return (
				resolveBaseUrlOverride(spec, config) ??
				parsePinnedProviderBaseUrl(
					spec.baseUrl ?? DEFAULT_OPENROUTER_BASE_URL,
					`provider "${spec.id}" baseUrl`,
				).baseUrl
			)
		case "gateway-anthropic":
			return `${resolveCloudflareGatewayTransport(spec, config).root}/anthropic`
		case "gateway-openai":
			return `${resolveCloudflareGatewayTransport(spec, config).root}/openai`
		case "gateway-compat":
			return `${resolveCloudflareGatewayTransport(spec, config).root}/compat`
		case "workers-ai":
			return resolveCloudflareWorkersAiBaseUrl(spec, config)
		case "vercel-ai-gateway":
		case "default":
			return resolveProviderBaseUrl(spec, config)
	}
}

export const providerWireOptions = (
	spec: ProviderSpec,
	format: WireFormat,
	resolvedBaseUrl: string,
	config: ProviderRuntimeConfig,
): WireFormatOptions => {
	if (spec.auth.kind === "cloudflare_ai_gateway") {
		const override = resolveBaseUrlOverride(spec, config)
		const allowedOrigins =
			override !== undefined
				? [new URL(override).origin]
				: [
						new URL(DEFAULT_CLOUDFLARE_AI_GATEWAY_HTTPS_ROOT).origin,
						new URL(DEFAULT_CLOUDFLARE_AI_GATEWAY_BINDING_ROOT).origin,
					]
		return { allowedOrigins, isolateSdkEnvHeaders: true }
	}
	if (spec.auth.kind === "cloudflare_workers_ai") {
		const override = resolveBaseUrlOverride(spec, config)
		const allowedOrigins = [new URL(override ?? DEFAULT_CLOUDFLARE_WORKERS_AI_BASE_ROOT).origin]
		return { allowedOrigins, isolateSdkEnvHeaders: true }
	}
	const expectedBaseUrl =
		spec.id === "openrouter"
			? resolveRouteBaseUrl(
					spec,
					format === "anthropic-messages" ? "openrouter-anthropic" : "openrouter-completions",
					config,
				)
			: resolvedBaseUrl
	const pinned = parsePinnedProviderBaseUrl(expectedBaseUrl, `provider "${spec.id}" baseUrl`)
	const isCanonicalVendorEndpoint =
		format === "anthropic-messages"
			? spec.id === "anthropic" && pinned.origin === CANONICAL_ANTHROPIC_ORIGIN
			: spec.id === "openai" && pinned.origin === CANONICAL_OPENAI_ORIGIN
	return {
		allowedOrigins: [pinned.origin],
		expectedBaseUrl: pinned.baseUrl,
		isolateSdkEnvHeaders: !isCanonicalVendorEndpoint,
	}
}

export const assertRuntimeProviderSpec = (spec: ProviderSpec): void => {
	if (isCatalogOnlyProviderSpec(spec)) {
		throw new Error(
			`Provider "${spec.id}" is a catalog-only projection and cannot be registered at runtime.`,
		)
	}
	assertValidProviderSpec(spec)
}
