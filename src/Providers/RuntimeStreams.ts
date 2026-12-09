import type { Api, Model, ProviderHeaders, ProviderStreams } from "@earendil-works/pi-ai"
import { CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL } from "@earendil-works/pi-ai/api/cloudflare-ai-binding"
import {
	DEFAULT_CLOUDFLARE_AI_GATEWAY_BINDING_ROOT,
	DEFAULT_CLOUDFLARE_AI_GATEWAY_HTTPS_ROOT,
	DEFAULT_CLOUDFLARE_WORKERS_AI_BASE_ROOT,
} from "./Providers.ts"
import {
	PLACEHOLDER_SDK_API_KEY,
	codecAcceptsHeaderOnlyAuth,
	getActiveHeader,
	hasActiveHeader,
} from "./RuntimeAuth.ts"
import {
	providerWireOptions,
	resolveBaseUrlOverride,
	resolveProviderBaseUrl,
	trimmedEnv,
} from "./RuntimeEndpoints.ts"
import type { ProviderAuthSpec, ProviderRuntimeConfig, ProviderSpec, WireFormat } from "./Types.ts"
import { createWireFormatStreams } from "./WireFormats.ts"

const wrapCustomAuthStreams = (
	streams: ProviderStreams,
	spec: ProviderSpec,
	format: WireFormat,
): ProviderStreams => {
	if (
		spec.source !== "custom" ||
		(spec.auth.kind !== "bearer" && spec.auth.kind !== "api_key_header")
	) {
		return streams
	}
	const configuredHeader =
		spec.auth.kind === "bearer" ? "authorization" : spec.auth.header.toLowerCase()
	const needsPlaceholderKey = !codecAcceptsHeaderOnlyAuth(format, configuredHeader)
	const sanitizeOptions = <
		TOptions extends { readonly apiKey?: string; readonly headers?: ProviderHeaders },
	>(
		options: TOptions | undefined,
	): (Omit<TOptions, "apiKey"> & { readonly apiKey?: string }) | undefined => {
		if (options === undefined || !hasActiveHeader(options.headers, configuredHeader)) {
			return options
		}
		if (needsPlaceholderKey) {
			return { ...options, apiKey: PLACEHOLDER_SDK_API_KEY }
		}
		const { apiKey: _stripped, ...rest } = options
		return rest
	}
	return {
		stream: (model, context, options) => streams.stream(model, context, sanitizeOptions(options)),
		streamSimple: (model, context, options) =>
			streams.streamSimple(model, context, sanitizeOptions(options)),
	}
}

const gatewayRouteSuffix = (model: Model<Api>): "/anthropic" | "/openai" | "/compat" => {
	if (model.baseUrl.endsWith("/anthropic") || model.api === "anthropic-messages") {
		return "/anthropic"
	}
	if (model.baseUrl.endsWith("/openai") || model.api === "openai-responses") {
		return "/openai"
	}
	return "/compat"
}

interface GatewayDispatchPlan {
	readonly model: Model<Api>
	readonly stripApiKey: boolean
	readonly fetchOverride?: typeof fetch
}

const resolveGatewayDispatch = (
	model: Model<Api>,
	spec: ProviderSpec,
	authSpec: Extract<ProviderAuthSpec, { readonly kind: "cloudflare_ai_gateway" }>,
	config: ProviderRuntimeConfig,
	options:
		| {
				readonly apiKey?: string
				readonly env?: Readonly<Record<string, string | undefined>>
				readonly headers?: ProviderHeaders
				readonly fetch?: typeof fetch
		  }
		| undefined,
): GatewayDispatchPlan => {
	const override = resolveBaseUrlOverride(spec, config)
	const suffix = gatewayRouteSuffix(model)
	const cfAuth = getActiveHeader(options?.headers, "cf-aig-authorization")
	const stripApiKey = cfAuth !== undefined && options?.apiKey !== undefined
	if (override !== undefined) {
		const baseUrl = `${override}${suffix}`
		return {
			model: model.baseUrl === baseUrl ? model : { ...model, baseUrl },
			stripApiKey,
		}
	}
	const isBindingAuth = cfAuth === `Bearer ${CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL}`
	const gatewayId =
		trimmedEnv(options?.env, authSpec.gatewayIdEnv) ?? trimmedEnv(config.env, authSpec.gatewayIdEnv)
	const accountId =
		trimmedEnv(options?.env, authSpec.accountIdEnv) ?? trimmedEnv(config.env, authSpec.accountIdEnv)
	if (isBindingAuth && gatewayId !== undefined && typeof config.aiBinding?.fetch === "function") {
		const baseUrl = `${DEFAULT_CLOUDFLARE_AI_GATEWAY_BINDING_ROOT}/${encodeURIComponent(gatewayId)}${suffix}`
		const bindingFetch = config.aiBinding.fetch.bind(config.aiBinding)
		return {
			model: model.baseUrl === baseUrl ? model : { ...model, baseUrl },
			stripApiKey,
			...(options?.fetch === undefined
				? {
						fetchOverride: (
							input: Parameters<typeof fetch>[0],
							init?: Parameters<typeof fetch>[1],
						) => bindingFetch(input, init),
					}
				: {}),
		}
	}
	if (accountId !== undefined && gatewayId !== undefined) {
		const baseUrl = `${DEFAULT_CLOUDFLARE_AI_GATEWAY_HTTPS_ROOT}/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayId)}${suffix}`
		return {
			model: model.baseUrl === baseUrl ? model : { ...model, baseUrl },
			stripApiKey,
		}
	}
	return { model, stripApiKey }
}

const wrapCloudflareStreams = (
	streams: ProviderStreams,
	spec: ProviderSpec,
	config: ProviderRuntimeConfig,
): ProviderStreams => {
	if (spec.auth.kind === "cloudflare_ai_gateway") {
		const authSpec = spec.auth
		return {
			stream: (model, context, options) => {
				const dispatch = resolveGatewayDispatch(model, spec, authSpec, config, options)
				const { apiKey: _dropped, ...rest } = options ?? {}
				const nextOptions = {
					...(dispatch.stripApiKey ? rest : options),
					...(dispatch.fetchOverride === undefined ? {} : { fetch: dispatch.fetchOverride }),
				}
				return streams.stream(dispatch.model, context, nextOptions)
			},
			streamSimple: (model, context, options) => {
				const dispatch = resolveGatewayDispatch(model, spec, authSpec, config, options)
				const { apiKey: _dropped, ...rest } = options ?? {}
				const nextOptions = {
					...(dispatch.stripApiKey ? rest : options),
					...(dispatch.fetchOverride === undefined ? {} : { fetch: dispatch.fetchOverride }),
				}
				return streams.streamSimple(dispatch.model, context, nextOptions)
			},
		}
	}
	if (spec.auth.kind === "cloudflare_workers_ai") {
		const authSpec = spec.auth
		const resolveModel = (
			model: Model<Api>,
			env: Readonly<Record<string, string | undefined>> | undefined,
		): Model<Api> => {
			const override = resolveBaseUrlOverride(spec, config)
			if (override !== undefined) {
				return model.baseUrl === override ? model : { ...model, baseUrl: override }
			}
			const accountId =
				trimmedEnv(env, authSpec.accountIdEnv) ?? trimmedEnv(config.env, authSpec.accountIdEnv)
			if (accountId === undefined) {
				return model
			}
			const baseUrl = `${DEFAULT_CLOUDFLARE_WORKERS_AI_BASE_ROOT}/${encodeURIComponent(accountId)}/ai/v1`
			return model.baseUrl === baseUrl ? model : { ...model, baseUrl }
		}
		return {
			stream: (model, context, options) =>
				streams.stream(resolveModel(model, options?.env), context, options),
			streamSimple: (model, context, options) =>
				streams.streamSimple(resolveModel(model, options?.env), context, options),
		}
	}
	return streams
}

export const buildProviderApiStreams = (
	spec: ProviderSpec,
	resolvedBaseUrl: string,
	config: ProviderRuntimeConfig,
	streamsOverride: ProviderStreams | undefined,
): Partial<Record<WireFormat, ProviderStreams>> => {
	const apiMap: Partial<Record<WireFormat, ProviderStreams>> = {}
	for (const format of spec.formats) {
		if (streamsOverride !== undefined) {
			apiMap[format] = streamsOverride
			continue
		}
		const wireOptions = providerWireOptions(spec, format, resolvedBaseUrl, config)
		const streams = wrapCloudflareStreams(
			wrapCustomAuthStreams(createWireFormatStreams(format, wireOptions), spec, format),
			spec,
			config,
		)
		const managed = config.managedProviderFetch
		if (managed === undefined) {
			apiMap[format] = streams
			continue
		}
		const canonicalConfig =
			(config.baseUrlOverrides?.[spec.id] ?? null) === null
				? config
				: { ...config, baseUrlOverrides: { ...config.baseUrlOverrides, [spec.id]: null } }
		const canonicalWireOptions =
			canonicalConfig === config
				? wireOptions
				: providerWireOptions(
						spec,
						format,
						resolveProviderBaseUrl(spec, canonicalConfig),
						canonicalConfig,
					)
		const canonicalStreams =
			canonicalConfig === config
				? streams
				: wrapCloudflareStreams(
						wrapCustomAuthStreams(
							createWireFormatStreams(format, canonicalWireOptions),
							spec,
							format,
						),
						spec,
						canonicalConfig,
					)
		const route = <TOptions extends { readonly fetch?: typeof fetch }>(
			model: Model<Api>,
			options: TOptions | undefined,
		) => {
			const transport = managed(spec.id)
			if (transport === undefined) {
				return { streams, model, options }
			}
			const baseUrl = canonicalWireOptions.expectedBaseUrl
			return {
				streams: canonicalStreams,
				model: baseUrl === undefined || model.baseUrl === baseUrl ? model : { ...model, baseUrl },
				options: { ...options, fetch: transport, apiKey: PLACEHOLDER_SDK_API_KEY },
			}
		}
		apiMap[format] = {
			stream: (model, context, options) => {
				const target = route(model, options)
				return target.streams.stream(target.model, context, target.options)
			},
			streamSimple: (model, context, options) => {
				const target = route(model, options)
				return target.streams.streamSimple(target.model, context, target.options)
			},
		}
	}
	return apiMap
}
