import { getCloudflareWorkersAiCatalogEntry, isKnownNonChatModel } from "./CatalogIndex.ts"
import { isKnownNonChatWorkersAiModel } from "./ModelFamilies.ts"
import { mergeModelDefaults, resolveDeclaredOrUnlisted } from "./ModelPlans.ts"
import type { ModelRoute, ResolvedProviderModelPlan } from "./ModelPlans.ts"
import { ownProperty } from "./Types.ts"
import type { ProviderSpec } from "./Types.ts"

const TEXT_ONLY_INPUT = ["text"] as const
const TEXT_AND_IMAGE_INPUT = ["text", "image"] as const

interface KnownWorkersAiModelSpec {
	readonly contextWindow: number
	readonly reasoning: boolean
	readonly input: ReadonlyArray<"text" | "image">
}

// Documented context windows and capabilities for Cloudflare Workers AI chat models
// that are not listed in pi-ai's curated `CLOUDFLARE_WORKERS_AI_MODELS` catalog.
// Keeping their true limits and modalities prevents Day-1 synthesis from admitting
// undersized legacy models, overstating context limits, or advertising unsupported
// image/reasoning capabilities.
const KNOWN_WORKERS_AI_GROUPS: ReadonlyArray<
	readonly [
		contextWindow: number,
		reasoning: boolean,
		input: ReadonlyArray<"text" | "image">,
		ids: string,
	]
> = [
	[
		2048,
		false,
		TEXT_ONLY_INPUT,
		"@cf/tinyllama/tinyllama-1.1b-chat-v1.0 @cf/microsoft/phi-2 @cf/tiiuae/falcon-7b-instruct",
	],
	[
		4096,
		false,
		TEXT_ONLY_INPUT,
		"@cf/meta/llama-2-7b-chat-int8 @cf/meta/llama-2-7b-chat-fp16 @cf/meta-llama/llama-2-7b-chat-hf-lora @hf/thebloke/llama-2-13b-chat-awq @cf/deepseek-ai/deepseek-math-7b-instruct @cf/defog/sqlcoder-7b-2 @hf/thebloke/zephyr-7b-beta-awq @cf/thebloke/discolm-german-7b-v1-awq @hf/thebloke/neural-chat-7b-v3-1-awq @cf/fblgit/una-cybertron-7b-v2-bf16",
	],
	[7968, false, TEXT_ONLY_INPUT, "@cf/meta/llama-3.1-8b-instruct"],
	[
		8192,
		false,
		TEXT_ONLY_INPUT,
		"@cf/mistral/mistral-7b-instruct-v0.1 @hf/thebloke/mistral-7b-instruct-v0.1-awq @hf/thebloke/openhermes-2.5-mistral-7b-awq @cf/openchat/openchat-3.5-0106 @hf/nexusflow/starling-lm-7b-beta @hf/google/gemma-7b-it @cf/google/gemma-2b-it-lora @cf/google/gemma-7b-it-lora @cf/meta/llama-3-8b-instruct @cf/meta/llama-3-8b-instruct-awq @cf/meta/llama-3.1-8b-instruct-awq",
	],
	[15_000, false, TEXT_ONLY_INPUT, "@cf/mistral/mistral-7b-instruct-v0.2-lora"],
	[
		16_384,
		false,
		TEXT_ONLY_INPUT,
		"@hf/thebloke/deepseek-coder-6.7b-base-awq @hf/thebloke/deepseek-coder-6.7b-instruct-awq",
	],
	[
		24_000,
		false,
		TEXT_ONLY_INPUT,
		"@hf/nousresearch/hermes-2-pro-mistral-7b @cf/meta/llama-3.1-70b-instruct",
	],
	[24_000, true, TEXT_ONLY_INPUT, "@cf/qwen/qwq-32b"],
	[32_000, false, TEXT_ONLY_INPUT, "@cf/meta/llama-3.1-8b-instruct-fp8"],
	[
		32_768,
		false,
		TEXT_ONLY_INPUT,
		"@hf/mistral/mistral-7b-instruct-v0.2 @cf/qwen/qwen1.5-0.5b-chat @cf/qwen/qwen1.5-1.8b-chat @cf/qwen/qwen1.5-7b-chat-awq @cf/qwen/qwen1.5-14b-chat-awq @cf/qwen/qwen2.5-coder-32b-instruct",
	],
	[60_000, false, TEXT_ONLY_INPUT, "@cf/meta/llama-3.2-1b-instruct"],
	[80_000, false, TEXT_ONLY_INPUT, "@cf/meta/llama-3.2-3b-instruct"],
	[80_000, true, TEXT_ONLY_INPUT, "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b"],
	[80_000, false, TEXT_AND_IMAGE_INPUT, "@cf/google/gemma-3-12b-it"],
	[128_000, false, TEXT_AND_IMAGE_INPUT, "@cf/meta/llama-3.2-11b-vision-instruct"],
]

let knownWorkersAiSpecCache: ReadonlyMap<string, KnownWorkersAiModelSpec> | undefined

const findKnownWorkersAiModelSpec = (modelId: string): KnownWorkersAiModelSpec | undefined => {
	if (knownWorkersAiSpecCache === undefined) {
		const map = new Map<string, KnownWorkersAiModelSpec>()
		for (const [contextWindow, reasoning, input, ids] of KNOWN_WORKERS_AI_GROUPS) {
			const info: KnownWorkersAiModelSpec = { contextWindow, reasoning, input }
			for (const id of ids.split(" ")) {
				map.set(id, info)
			}
		}
		knownWorkersAiSpecCache = map
	}
	return knownWorkersAiSpecCache.get(modelId)
}

const resolveKnownWorkersAiPlan = (
	spec: ProviderSpec,
	modelId: string,
	wireModelId: string,
	route: ModelRoute,
	minContextWindow: number,
	known: KnownWorkersAiModelSpec,
): ResolvedProviderModelPlan | undefined => {
	const declared = ownProperty(spec.models, modelId)
	if (declared === undefined && spec.allowUnlistedModels === false) {
		return undefined
	}
	const defaults = mergeModelDefaults(
		{
			contextWindow: known.contextWindow,
			maxTokens: Math.min(4096, known.contextWindow),
			reasoning: known.reasoning,
			input: known.input,
		},
		declared,
	)
	const contextWindow = defaults.contextWindow ?? known.contextWindow
	if (contextWindow < minContextWindow) {
		return undefined
	}
	return {
		kind: "synthesized",
		cataloged: declared !== undefined,
		wireModelId,
		format: "openai-completions",
		route,
		contextWindow,
		defaults,
	}
}

export const resolveGatewayWorkersAiModelPlan = (
	spec: ProviderSpec,
	modelId: string,
	minContextWindow: number,
): ResolvedProviderModelPlan | undefined => {
	const subId = modelId.slice("workers-ai/".length)
	if (subId.length === 0 || isKnownNonChatModel("cloudflare-workers-ai", subId)) {
		return undefined
	}
	const workersEntry = getCloudflareWorkersAiCatalogEntry(subId)
	if (workersEntry !== undefined) {
		return workersEntry.contextWindow >= minContextWindow
			? {
					kind: "indexed",
					cataloged: true,
					wireModelId: modelId,
					format: "openai-completions",
					route: "gateway-compat",
					entry: workersEntry,
				}
			: undefined
	}
	if (isKnownNonChatWorkersAiModel(subId)) {
		return undefined
	}
	const knownWorkersSpec = findKnownWorkersAiModelSpec(subId)
	if (knownWorkersSpec !== undefined) {
		return resolveKnownWorkersAiPlan(
			spec,
			modelId,
			modelId,
			"gateway-compat",
			minContextWindow,
			knownWorkersSpec,
		)
	}
	return resolveDeclaredOrUnlisted(
		spec,
		modelId,
		modelId,
		"openai-completions",
		"gateway-compat",
		minContextWindow,
	)
}

export const resolveCloudflareWorkersAiModelPlan = (
	spec: ProviderSpec,
	modelId: string,
	minContextWindow: number,
): ResolvedProviderModelPlan | undefined => {
	if (isKnownNonChatModel("cloudflare-workers-ai", modelId)) {
		return undefined
	}
	const entry = getCloudflareWorkersAiCatalogEntry(modelId)
	if (entry !== undefined) {
		return entry.contextWindow >= minContextWindow
			? {
					kind: "indexed",
					cataloged: true,
					wireModelId: entry.id,
					format: "openai-completions",
					route: "workers-ai",
					entry,
				}
			: undefined
	}
	if (isKnownNonChatWorkersAiModel(modelId)) {
		return undefined
	}
	const knownWorkersSpec = findKnownWorkersAiModelSpec(modelId)
	if (knownWorkersSpec !== undefined) {
		return resolveKnownWorkersAiPlan(
			spec,
			modelId,
			modelId,
			"workers-ai",
			minContextWindow,
			knownWorkersSpec,
		)
	}
	return resolveDeclaredOrUnlisted(
		spec,
		modelId,
		modelId,
		"openai-completions",
		"workers-ai",
		minContextWindow,
	)
}
