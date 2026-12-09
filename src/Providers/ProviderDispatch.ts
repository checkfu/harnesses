import { createModels } from "@earendil-works/pi-ai/models"
import { materializeModelPlan } from "./ModelMaterialization.ts"
import { resolveProviderDispatchPlan } from "./ModelResolution.ts"
import { modelPriceEvidence } from "./Pricing.ts"
import { buildPiProvider } from "./ProviderRegistry.ts"
import { DEFAULT_CLOUDFLARE_WORKERS_AI_BASE_ROOT, findProvider } from "./Providers.ts"
import { EMPTY_AUTH_CONTEXT } from "./RuntimeAuth.ts"
import {
	gatewaySuffixForFormat,
	resolveCloudflareGatewayTransport,
	resolveProviderBaseUrl,
	resolveRouteBaseUrl,
	trimmedEnv,
} from "./RuntimeEndpoints.ts"
import type { ProviderRuntimeConfig, ProviderSpec, WireFormat } from "./Types.ts"

const dispatchPaths = {
	"anthropic-messages": "/v1/messages",
	"openai-responses": "/responses",
	"openai-completions": "/chat/completions",
} satisfies Record<WireFormat, string>

const isManagedTransportSupported = (spec: ProviderSpec) =>
	spec.source === "builtin" && (spec.auth.kind === "bearer" || spec.auth.kind === "api_key_header")

/** Resolves the provider wire route for an SDK or harness that owns its own model request. */
export const resolveProviderDispatch = async (
	config: ProviderRuntimeConfig,
	selection: {
		readonly provider: string
		readonly modelId: string
		readonly wireFormat: WireFormat
	},
	signal: AbortSignal,
) => {
	signal.throwIfAborted()
	const { provider, modelId, wireFormat } = selection
	const spec = findProvider(provider, config.customProviders)
	if (spec === undefined) {
		return undefined
	}
	const plan = resolveProviderDispatchPlan(spec, modelId, wireFormat, config.minContextWindow)
	if (plan === undefined) {
		return undefined
	}
	const managed = config.managedProviderFetch?.(spec.id)
	if (managed !== undefined && !isManagedTransportSupported(spec)) {
		return undefined
	}
	// Custody uses the canonical provider endpoint. Deployment loopback overrides only take
	// effect for deployment credentials.
	const runtimeConfig =
		managed === undefined
			? config
			: { ...config, baseUrlOverrides: { ...config.baseUrlOverrides, [spec.id]: null } }
	const model = materializeModelPlan(
		spec,
		plan,
		resolveRouteBaseUrl(spec, plan.route, runtimeConfig),
	)
	if (model === undefined) {
		return undefined
	}
	const pricing = { model, evidence: modelPriceEvidence(config, model) }
	const route = { provider, wireFormat, pricing }
	const headers = new Headers()
	if (wireFormat === "anthropic-messages") {
		headers.set("anthropic-version", "2023-06-01")
	}
	if (managed === undefined) {
		const models = createModels({ authContext: EMPTY_AUTH_CONTEXT })
		models.setProvider(buildPiProvider(spec, runtimeConfig))
		const auth = await models.getAuth(model, { signal })
		if (auth === undefined) {
			return undefined
		}
		for (const [name, value] of Object.entries(auth.auth.headers ?? {})) {
			if (value !== null) {
				headers.set(name, value)
			}
		}
		if (auth.auth.apiKey !== undefined) {
			if (spec.auth.kind === "api_key_header" && !headers.has(spec.auth.header)) {
				headers.set(spec.auth.header, auth.auth.apiKey)
			}
			if (
				(spec.auth.kind === "bearer" || spec.auth.kind === "cloudflare_workers_ai") &&
				!headers.has("authorization")
			) {
				headers.set("authorization", `Bearer ${auth.auth.apiKey}`)
			}
		}
	}
	if (spec.auth.kind === "cloudflare_ai_gateway") {
		const gateway = resolveCloudflareGatewayTransport(spec, runtimeConfig)
		const gatewayModel =
			plan.route === "gateway-anthropic"
				? `anthropic/${plan.wireModelId}`
				: plan.route === "gateway-openai"
					? `openai/${plan.wireModelId}`
					: plan.wireModelId
		if (gateway.mode === "https") {
			const account = trimmedEnv(config.env, spec.auth.accountIdEnv)
			const id = trimmedEnv(config.env, spec.auth.gatewayIdEnv)
			const authorization = headers.get("cf-aig-authorization")
			if (account === undefined || id === undefined || authorization === null) {
				return undefined
			}
			headers.delete("cf-aig-authorization")
			headers.set("authorization", authorization)
			headers.set("cf-aig-gateway-id", id)
			const path = wireFormat === "anthropic-messages" ? "/messages" : dispatchPaths[wireFormat]
			return {
				...route,
				model: gatewayModel.replace(/^workers-ai\/(?=@cf\/)/u, ""),
				endpoint: new URL(
					`${DEFAULT_CLOUDFLARE_WORKERS_AI_BASE_ROOT}/${encodeURIComponent(account)}/ai/v1${path}`,
				),
				headers,
			}
		}
		const binding = gateway.mode === "binding" ? config.aiBinding : undefined
		if (binding?.fetch !== undefined) {
			headers.delete("cf-aig-authorization")
		}
		return {
			...route,
			model: wireFormat === "openai-completions" ? gatewayModel : plan.wireModelId,
			endpoint: new URL(
				`${gateway.root}${gatewaySuffixForFormat(wireFormat)}${dispatchPaths[wireFormat]}`,
			),
			headers,
			...(binding?.fetch === undefined ? {} : { fetch: binding.fetch.bind(binding) }),
		}
	}
	const baseUrl =
		spec.id === "openrouter"
			? resolveRouteBaseUrl(
					spec,
					wireFormat === "anthropic-messages" ? "openrouter-anthropic" : "openrouter-completions",
					runtimeConfig,
				)
			: resolveProviderBaseUrl(spec, runtimeConfig)
	return {
		...route,
		model: plan.wireModelId,
		endpoint: new URL(`${baseUrl.replace(/\/$/u, "")}${dispatchPaths[wireFormat]}`),
		headers,
		...(managed === undefined ? {} : { fetch: managed }),
	}
}

export const resolveChatCompletionsDispatch = (
	config: ProviderRuntimeConfig,
	selection: { readonly provider: string; readonly modelId: string },
	signal: AbortSignal,
) => resolveProviderDispatch(config, { ...selection, wireFormat: "openai-completions" }, signal)
