/**
 * Regenerates the compact provider catalog data from the installed `@earendil-works/pi-ai` catalogs.
 *
 * Run with: `bun scripts/sync-catalog-index.ts`
 */

import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import { hasApi } from "@earendil-works/pi-ai/models"
import {
	ANTHROPIC_CLASSIFIER_MODELS,
	ANTHROPIC_IMAGE_MODELS,
	ANTHROPIC_MODELS,
} from "@earendil-works/pi-ai/providers/anthropic.models"
import {
	CLOUDFLARE_AI_GATEWAY_CLASSIFIER_MODELS,
	CLOUDFLARE_AI_GATEWAY_IMAGE_MODELS,
	CLOUDFLARE_AI_GATEWAY_MODELS,
} from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway.models"
import {
	CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS,
	CLOUDFLARE_WORKERS_AI_IMAGE_MODELS,
	CLOUDFLARE_WORKERS_AI_MODELS,
} from "@earendil-works/pi-ai/providers/cloudflare-workers-ai.models"
import {
	OPENAI_CLASSIFIER_MODELS,
	OPENAI_IMAGE_MODELS,
	OPENAI_MODELS,
} from "@earendil-works/pi-ai/providers/openai.models"
import {
	OPENROUTER_CLASSIFIER_MODELS,
	OPENROUTER_IMAGE_MODELS,
	OPENROUTER_MODELS,
} from "@earendil-works/pi-ai/providers/openrouter.models"
import * as Schema from "effect/Schema"
import type { CostTierTuple, CostTuple } from "../src/Providers/CatalogCapabilities.generated.ts"
import type { WireFormat } from "../src/Providers/Types.ts"

const ROOT_DIR = resolve(import.meta.dirname, "..")
const catalogPackage = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String })),
)(readFileSync(new URL("../package.json", import.meta.resolve("@earendil-works/pi-ai")), "utf8"))

const formatInt = (value: number): string => {
	const raw = String(value)
	return raw.length >= 5 ? raw.replaceAll(/\B(?=(\d{3})+(?!\d))/g, "_") : raw
}

const isWireModel = (model: Model<Api>): model is Model<WireFormat> =>
	hasApi(model, "openai-completions") ||
	hasApi(model, "anthropic-messages") ||
	hasApi(model, "openai-responses")

const apiCode = (api: WireFormat): number => {
	switch (api) {
		case "openai-completions":
			return 0
		case "anthropic-messages":
			return 1
		case "openai-responses":
			return 2
	}
}

const makePalette = () => {
	const indexByKey = new Map<string, number>()
	const items: Array<unknown> = []
	return {
		intern: (value: unknown): number => {
			if (value === undefined) {
				return -1
			}
			const key = JSON.stringify(value)
			const existing = indexByKey.get(key)
			if (existing !== undefined) {
				return existing
			}
			const idx = items.length
			indexByKey.set(key, idx)
			items.push(value)
			return idx
		},
		items,
	}
}

const costsPalette = makePalette()
const thinkingMaps = makePalette()
const anthropicCompats = makePalette()
const openAIResponsesCompats = makePalette()
const openAICompletionsCompats = makePalette()
const inputLimitsPalette = makePalette()

const encodeCostTuple = ({ cost, id }: Model<WireFormat>): CostTuple => {
	const base = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite] as const
	const tiers = cost.tiers?.map((tier): CostTierTuple => [
		tier.inputTokensAbove,
		tier.input,
		tier.output,
		tier.cacheRead,
		tier.cacheWrite,
	])
	if (cost.imageOutput !== undefined) {
		if (!Number.isFinite(cost.imageOutput) || cost.imageOutput < 0) {
			throw new Error(`Invalid image output rate for ${id}`)
		}
		return [...base, tiers ?? null, cost.imageOutput]
	}
	return tiers === undefined || tiers.length === 0 ? base : [...base, tiers]
}

const compatIndexOf = (model: Model<WireFormat>): number => {
	if (hasApi(model, "anthropic-messages")) {
		return anthropicCompats.intern(model.compat)
	}
	if (hasApi(model, "openai-responses")) {
		return openAIResponsesCompats.intern(model.compat)
	}
	return openAICompletionsCompats.intern(model.compat)
}

const encodeRows = (catalog: Readonly<Record<string, Model<Api>>>): ReadonlyArray<string> =>
	Object.values(catalog)
		.filter(isWireModel)
		.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map((model) => {
			const hasImage = model.input.includes("image")
			const flags = apiCode(model.api) | (model.reasoning ? 4 : 0) | (hasImage ? 8 : 0)
			const costIdx = costsPalette.intern(encodeCostTuple(model))
			const tlmIdx = thinkingMaps.intern(model.thinkingLevelMap)
			const compatIdx = compatIndexOf(model)
			const limIdx = inputLimitsPalette.intern(model.inputLimits)
			const parts: Array<string> = [
				JSON.stringify(model.id),
				formatInt(model.contextWindow),
				formatInt(model.maxTokens),
				String(flags),
				String(costIdx),
			]
			if (limIdx !== -1) {
				parts.push(String(tlmIdx), String(compatIdx), String(limIdx))
			} else if (compatIdx !== -1) {
				parts.push(String(tlmIdx), String(compatIdx))
			} else if (tlmIdx !== -1) {
				parts.push(String(tlmIdx))
			}
			return `\t[${parts.join(", ")}],`
		})

const stripColonSuffix = (id: string): string => {
	const colonIndex = id.indexOf(":")
	return colonIndex === -1 ? id : id.slice(0, colonIndex)
}

const collectNonChatOnlyIds = (
	chatCatalog: Readonly<Record<string, { readonly id: string }>>,
	otherCatalogs: ReadonlyArray<Readonly<Record<string, { readonly id: string }>>>,
	options?: {
		readonly extraCandidates?: ReadonlyArray<string>
		readonly indexVariantBaseIds?: boolean
	},
): ReadonlyArray<string> => {
	const chatIds = new Set(Object.values(chatCatalog).map((model) => model.id))
	const chatBaseIds = new Set(Object.values(chatCatalog).map((model) => stripColonSuffix(model.id)))
	const nonChatIds = new Set<string>()
	const record = (id: string) => {
		if (!chatIds.has(id)) {
			nonChatIds.add(id)
		}
		if (options?.indexVariantBaseIds) {
			const baseId = stripColonSuffix(id)
			if (baseId !== id && !chatIds.has(baseId) && !chatBaseIds.has(baseId)) {
				nonChatIds.add(baseId)
			}
		}
	}
	for (const catalog of otherCatalogs) {
		for (const model of Object.values(catalog)) {
			record(model.id)
		}
	}
	for (const id of options?.extraCandidates ?? []) {
		record(id)
	}
	return [...nonChatIds].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

const prefixedOpenRouterNonChatIds = (prefix: string): ReadonlyArray<string> => {
	const catalogs: ReadonlyArray<Readonly<Record<string, { readonly id: string }>>> = [
		OPENROUTER_IMAGE_MODELS,
		OPENROUTER_CLASSIFIER_MODELS,
	]
	const ids: Array<string> = []
	for (const catalog of catalogs) {
		for (const model of Object.values(catalog)) {
			if (model.id.startsWith(prefix)) {
				const stripped = model.id.slice(prefix.length)
				ids.push(stripped)
				const base = stripColonSuffix(stripped)
				if (base !== stripped) {
					ids.push(base)
				}
			}
		}
	}
	return ids
}

const openRouterRows = encodeRows(OPENROUTER_MODELS)
const cloudflareAiGatewayRows = encodeRows(CLOUDFLARE_AI_GATEWAY_MODELS)
const cloudflareWorkersAiRows = encodeRows(CLOUDFLARE_WORKERS_AI_MODELS)

const openAINonChatIds = collectNonChatOnlyIds(
	OPENAI_MODELS,
	[OPENAI_IMAGE_MODELS, OPENAI_CLASSIFIER_MODELS],
	{ extraCandidates: prefixedOpenRouterNonChatIds("openai/") },
)
const anthropicNonChatIds = collectNonChatOnlyIds(
	ANTHROPIC_MODELS,
	[ANTHROPIC_IMAGE_MODELS, ANTHROPIC_CLASSIFIER_MODELS],
	{ extraCandidates: prefixedOpenRouterNonChatIds("anthropic/") },
)
// Known embedding-only OpenRouter models that are not represented in pi-ai's
// chat, image, or classifier catalogs.
const OPENROUTER_EXTRA_NON_CHAT_IDS: ReadonlyArray<string> = [
	"baai/bge-base-en-v1.5",
	"baai/bge-large-en-v1.5",
	"baai/bge-m3",
	"google/gemini-embedding-001",
	"google/gemini-embedding-2",
	"google/gemini-embedding-2-preview",
	"intfloat/e5-base-v2",
	"intfloat/e5-large-v2",
	"intfloat/multilingual-e5-large",
	"mistralai/codestral-embed-2505",
	"mistralai/mistral-embed-2312",
	"nvidia/llama-nemotron-embed-vl-1b-v2",
	"openai/text-embedding-3-large",
	"openai/text-embedding-3-small",
	"openai/text-embedding-ada-002",
	"perplexity/pplx-embed-v1-0.6b",
	"qwen/qwen3-embedding-0.6b",
	"qwen/qwen3-embedding-4b",
	"qwen/qwen3-embedding-8b",
	"sentence-transformers/all-minilm-l6-v2",
	"thenlper/gte-base",
	"thenlper/gte-large",
]

const openRouterNonChatIds = collectNonChatOnlyIds(
	OPENROUTER_MODELS,
	[OPENROUTER_IMAGE_MODELS, OPENROUTER_CLASSIFIER_MODELS],
	{ indexVariantBaseIds: true, extraCandidates: OPENROUTER_EXTRA_NON_CHAT_IDS },
)
const cloudflareAiGatewayNonChatIds = collectNonChatOnlyIds(CLOUDFLARE_AI_GATEWAY_MODELS, [
	CLOUDFLARE_AI_GATEWAY_IMAGE_MODELS,
	CLOUDFLARE_AI_GATEWAY_CLASSIFIER_MODELS,
])
// Known non-chat Workers AI models from Cloudflare's official Workers AI catalog
// (embeddings, rerankers, ASR/STT, TTS, image generation/classification, summarization,
// translation, turn-detection, and safety guardrails) that are not represented in pi-ai's
// small image/classifier catalogs.
const CLOUDFLARE_WORKERS_AI_EXTRA_NON_CHAT_IDS: ReadonlyArray<string> = [
	"@cf/ai4bharat/indictrans2-en-indic-1B",
	"@cf/baai/bge-base-en-v1.5",
	"@cf/baai/bge-large-en-v1.5",
	"@cf/baai/bge-m3",
	"@cf/baai/bge-reranker-base",
	"@cf/baai/bge-small-en-v1.5",
	"@cf/black-forest-labs/flux-1-schnell",
	"@cf/black-forest-labs/flux-2-dev",
	"@cf/black-forest-labs/flux-2-klein-4b",
	"@cf/black-forest-labs/flux-2-klein-9b",
	"@cf/bytedance/stable-diffusion-xl-lightning",
	"@cf/deepgram/aura-1",
	"@cf/deepgram/aura-2-en",
	"@cf/deepgram/aura-2-es",
	"@cf/deepgram/flux",
	"@cf/deepgram/nova-3",
	"@cf/facebook/bart-large-cnn",
	"@cf/google/embeddinggemma-300m",
	"@cf/huggingface/distilbert-sst-2-int8",
	"@cf/leonardo/lucid-origin",
	"@cf/leonardo/phoenix-1.0",
	"@cf/llava-hf/llava-1.5-7b-hf",
	"@cf/lykon/dreamshaper-8-lcm",
	"@cf/meta/llama-guard-3-8b",
	"@cf/meta/m2m100-1.2b",
	"@cf/microsoft/resnet-50",
	"@cf/moondream/moondream3.1-9B-A2B",
	"@cf/myshell-ai/melotts",
	"@cf/nvidia/nemotron-speech-streaming-en-0.6b",
	"@cf/openai/whisper",
	"@cf/openai/whisper-large-v3-turbo",
	"@cf/openai/whisper-tiny-en",
	"@cf/pfnet/plamo-embedding-1b",
	"@cf/pipecat-ai/smart-turn-v2",
	"@cf/qwen/qwen3-embedding-0.6b",
	"@cf/runwayml/stable-diffusion-v1-5-inpainting",
	"@cf/stabilityai/stable-diffusion-xl-base-1.0",
	"@cf/unum/uform-gen2-qwen-500m",
]

const cloudflareWorkersAiNonChatIds = collectNonChatOnlyIds(
	CLOUDFLARE_WORKERS_AI_MODELS,
	[CLOUDFLARE_WORKERS_AI_IMAGE_MODELS, CLOUDFLARE_WORKERS_AI_CLASSIFIER_MODELS],
	{ extraCandidates: CLOUDFLARE_WORKERS_AI_EXTRA_NON_CHAT_IDS },
)

const formatStringArray = (items: ReadonlyArray<string>): string =>
	items.length === 0
		? "[]"
		: `[\n${items.map((item) => `\t${JSON.stringify(item)},`).join("\n")}\n]`

const catalogIndexSource = `// Generated by bun scripts/sync-catalog-index.ts

export const PI_CATALOG_SOURCE = ${JSON.stringify(`${catalogPackage.name}@${catalogPackage.version}`)}

// Tuple format:
//   [id, contextWindow, maxTokens, flags, costIndex, thinkingLevelMapIndex?, compatIndex?, inputLimitsIndex?]
// flags bits:
//   bits 0..1: api (0 = openai-completions, 1 = anthropic-messages, 2 = openai-responses)
//   bit 2 (4): reasoning
//   bit 3 (8): image input supported (otherwise ["text"])
export type CatalogRow = readonly [
	id: string,
	contextWindow: number,
	maxTokens: number,
	flags: number,
	costIndex: number,
	thinkingLevelMapIndex?: number,
	compatIndex?: number,
	inputLimitsIndex?: number,
]

export const OPENROUTER_ROWS: ReadonlyArray<CatalogRow> = [
${openRouterRows.join("\n")}
]

export const CLOUDFLARE_AI_GATEWAY_ROWS: ReadonlyArray<CatalogRow> = [
${cloudflareAiGatewayRows.join("\n")}
]

export const CLOUDFLARE_WORKERS_AI_ROWS: ReadonlyArray<CatalogRow> = [
${cloudflareWorkersAiRows.join("\n")}
]

export const OPENAI_NON_CHAT_IDS: ReadonlyArray<string> = ${formatStringArray(openAINonChatIds)}

export const ANTHROPIC_NON_CHAT_IDS: ReadonlyArray<string> = ${formatStringArray(anthropicNonChatIds)}

export const OPENROUTER_NON_CHAT_IDS: ReadonlyArray<string> = ${formatStringArray(openRouterNonChatIds)}

export const CLOUDFLARE_AI_GATEWAY_NON_CHAT_IDS: ReadonlyArray<string> = ${formatStringArray(cloudflareAiGatewayNonChatIds)}

export const CLOUDFLARE_WORKERS_AI_NON_CHAT_IDS: ReadonlyArray<string> = ${formatStringArray(cloudflareWorkersAiNonChatIds)}
`

const catalogCapabilitiesSource = `// Generated by bun scripts/sync-catalog-index.ts

import type {
	AnthropicMessagesCompat,
	Model,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
} from "@earendil-works/pi-ai"
import type { WireFormat } from "./Types.ts"

export type IndexedThinkingLevelMap = NonNullable<Model<WireFormat>["thinkingLevelMap"]>
export type IndexedInputLimits = NonNullable<Model<WireFormat>["inputLimits"]>

export type CostTierTuple = readonly [
	inputTokensAbove: number,
	input: number,
	output: number,
	cacheRead: number,
	cacheWrite: number,
]

export type CostTuple = readonly [
	input: number,
	output: number,
	cacheRead: number,
	cacheWrite: number,
	tiers?: ReadonlyArray<CostTierTuple> | null,
	imageOutput?: number,
]

export const MODEL_COSTS: ReadonlyArray<CostTuple> = [
${costsPalette.items.map((item) => `\t${JSON.stringify(item)},`).join("\n")}
]

export const THINKING_LEVEL_MAPS: ReadonlyArray<IndexedThinkingLevelMap> = [
${thinkingMaps.items.map((item) => `\t${JSON.stringify(item)},`).join("\n")}
]

export const ANTHROPIC_COMPATS: ReadonlyArray<AnthropicMessagesCompat> = [
${anthropicCompats.items.map((item) => `\t${JSON.stringify(item)},`).join("\n")}
]

export const OPENAI_RESPONSES_COMPATS: ReadonlyArray<OpenAIResponsesCompat> = [
${openAIResponsesCompats.items.map((item) => `\t${JSON.stringify(item)},`).join("\n")}
]

export const OPENAI_COMPLETIONS_COMPATS: ReadonlyArray<OpenAICompletionsCompat> = [
${openAICompletionsCompats.items.map((item) => `\t${JSON.stringify(item)},`).join("\n")}
]

export const MODEL_INPUT_LIMITS: ReadonlyArray<IndexedInputLimits> = [
${inputLimitsPalette.items.map((item) => `\t${JSON.stringify(item)},`).join("\n")}
]
`

writeFileSync(
	resolve(ROOT_DIR, "src/Providers/CatalogIndex.generated.ts"),
	catalogIndexSource,
	"utf8",
)
writeFileSync(
	resolve(ROOT_DIR, "src/Providers/CatalogCapabilities.generated.ts"),
	catalogCapabilitiesSource,
	"utf8",
)
