import { MAX_MODEL_ID_LENGTH } from "./Types.ts"

const hasControlOrWhitespace = (value: string): boolean => {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i)
		if (code <= 0x20 || code === 0x7f) {
			return true
		}
	}
	return /\s/.test(value)
}

export const isValidModelId = (modelId: string): boolean =>
	modelId.length > 0 && modelId.length <= MAX_MODEL_ID_LENGTH && !hasControlOrWhitespace(modelId)

export const stripVariantSuffix = (modelId: string): string => {
	const colonIndex = modelId.indexOf(":")
	return colonIndex === -1 ? modelId : modelId.slice(0, colonIndex)
}

export const isFreeVariantId = (modelId: string): boolean => {
	const colonIndex = modelId.indexOf(":")
	return colonIndex !== -1 && modelId.slice(colonIndex) === ":free"
}

const stripOpenAISnapshotSuffix = (modelId: string): string | undefined => {
	const withoutIsoDate = modelId.replace(/-\d{4}-\d{2}-\d{2}$/, "")
	if (withoutIsoDate !== modelId && withoutIsoDate.length > 0) {
		return withoutIsoDate
	}
	const withoutLegacyDate = modelId.replace(/-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, "")
	return withoutLegacyDate !== modelId && withoutLegacyDate.length > 0
		? withoutLegacyDate
		: undefined
}

const appendUniqueCandidate = (list: Array<string>, value: string | undefined): void => {
	if (value !== undefined && value.length > 0 && !list.includes(value)) {
		list.push(value)
	}
}

const openAIFineTuneBaseCandidates = (modelId: string): ReadonlyArray<string> => {
	if (!modelId.startsWith("ft:")) {
		return []
	}
	const rest = modelId.slice(3)
	const nextColon = rest.indexOf(":")
	if (nextColon <= 0 || nextColon >= rest.length - 1) {
		return []
	}
	const rawBase = rest.slice(0, nextColon)
	const candidates: Array<string> = [rawBase]
	appendUniqueCandidate(candidates, stripOpenAISnapshotSuffix(rawBase))
	return candidates
}

export const openAIBaseModelCandidates = (modelId: string): ReadonlyArray<string> => {
	const fineTuneCandidates = openAIFineTuneBaseCandidates(modelId)
	if (fineTuneCandidates.length > 0) {
		return fineTuneCandidates
	}
	const candidates: Array<string> = []
	appendUniqueCandidate(candidates, stripOpenAISnapshotSuffix(modelId))
	return candidates
}

const openAIModelFamilyCandidates = (modelId: string): ReadonlyArray<string> => {
	const fineTuneCandidates = openAIFineTuneBaseCandidates(modelId)
	if (fineTuneCandidates.length > 0) {
		return fineTuneCandidates
	}
	return [modelId, ...openAIBaseModelCandidates(modelId)]
}

export const anthropicBaseModelCandidates = (modelId: string): ReadonlyArray<string> => {
	const undated = modelId.replace(/-\d{8}$/, "")
	return undated !== modelId && undated.length > 0 ? [undated] : []
}

// Exact catalog entries are resolved before this check. Retired OpenAI families
// have no reliable Day-1 defaults, including snapshots and fine-tuned copies.
const isHistoricalOpenAIModel = (id: string): boolean => {
	const base = id.startsWith("ft:") ? (id.split(":")[1] ?? "") : (id.split(":")[0] ?? "")
	return /^(?:gpt-3\.5-turbo|gpt-4|computer-use-preview|o1)(?:-|$)/u.test(base)
}

// These IDs lost their catalog descriptors in Pi 1.7. Exact, derived and explicitly
// declared models are resolved before the generic unlisted fallback.
const OPENAI_MODELS_WITHOUT_CATALOG_LIMITS = new Set([
	"gpt-4.1-nano",
	"gpt-4o-2024-05-13",
	"gpt-5-chat-latest",
	"gpt-5.3-codex-spark",
	"o3-mini",
	"o4-mini",
])
const OPENROUTER_MODELS_WITHOUT_CATALOG_LIMITS = new Set([
	"dots-studio/dots-3-note-preview:free",
	"inclusionai/ling-3.2-flash:free",
	"meituan/longcat-2.0",
	"mistralai/mistral-medium-3",
	"mistralai/mistral-medium-3.1",
	"moonshotai/kimi-k2-thinking",
	"tencent/hy3-preview",
	"unbiased/pareto-26.10",
	"unbiased/pareto-26.10-preview",
	"unbiased/pareto-26.9",
	"xiaomi/mimo-v2.5",
	"xiaomi/mimo-v2.5-pro",
	"~unbiased/pareto-latest",
])
const WORKERS_AI_MODELS_WITHOUT_CATALOG_LIMITS = new Set([
	"@cf/deepseek-ai/deepseek-v4-flash-0731",
	"@cf/deepseek-ai/deepseek-v4-pro-0813",
	"@cf/moonshotai/kimi-k2.6",
	"@cf/moonshotai/kimi-k2.7-code",
	"@cf/nvidia/nemotron-3-120b-a12b",
	"@cf/qwen/qwen3-30b-a3b-fp8",
	"@cf/zai-org/glm-5.2",
	"@cf/zai-org/glm-5.3-flash",
])

export const lacksCatalogLimits = (provider: string, modelId: string): boolean => {
	const openRouterId =
		provider === "openrouter"
			? modelId
			: provider === "cloudflare-ai-gateway" && modelId.startsWith("openrouter/")
				? modelId.slice("openrouter/".length)
				: undefined
	if (
		openRouterId !== undefined &&
		(OPENROUTER_MODELS_WITHOUT_CATALOG_LIMITS.has(openRouterId) ||
			OPENROUTER_MODELS_WITHOUT_CATALOG_LIMITS.has(stripVariantSuffix(openRouterId)))
	) {
		return true
	}
	if (
		(provider === "cloudflare-workers-ai" || provider === "cloudflare-ai-gateway") &&
		WORKERS_AI_MODELS_WITHOUT_CATALOG_LIMITS.has(modelId.replace(/^workers-ai\//u, ""))
	) {
		return true
	}
	const routedId = openRouterId ?? modelId
	const mayRouteOpenAI = openRouterId !== undefined || provider === "cloudflare-ai-gateway"
	const openAIId =
		provider === "openai" || (mayRouteOpenAI && !routedId.includes("/"))
			? routedId
			: mayRouteOpenAI
				? /^~?openai\/(.+)$/u.exec(routedId)?.[1]
				: undefined
	if (openAIId === undefined) {
		return false
	}
	const family = openAIId.startsWith("ft:") ? openAIId : stripVariantSuffix(openAIId)
	return (
		isHistoricalOpenAIModel(family) ||
		openAIModelFamilyCandidates(family).some((id) => OPENAI_MODELS_WITHOUT_CATALOG_LIMITS.has(id))
	)
}

const OPENAI_NON_CHAT_PREFIXES = [
	"text-embedding-",
	"text-davinci-",
	"code-davinci-",
	"text-curie-",
	"text-babbage-",
	"text-ada-",
	"gpt-3.5-turbo-instruct-",
	"whisper-",
	"tts-",
	"dall-e-",
	"gpt-image-",
	"chatgpt-image-",
	"sora-",
	"omni-moderation-",
	"text-moderation-",
] as const

const OPENAI_NON_CHAT_EXACT = new Set([
	"ada",
	"babbage",
	"babbage-002",
	"curie",
	"curie-instruct-beta",
	"davinci",
	"davinci-002",
	"davinci-instruct-beta",
	"gpt-3.5-turbo-instruct",
])

const OPENAI_NON_CHAT_SEGMENT = /(?:^|-)(?:transcribe|tts|realtime)(?:-|$)/

export const isKnownNonChatOpenAIModel = (modelId: string): boolean => {
	for (const candidate of openAIModelFamilyCandidates(modelId)) {
		const normalized = stripOpenAISnapshotSuffix(candidate) ?? candidate
		if (
			OPENAI_NON_CHAT_EXACT.has(normalized) ||
			OPENAI_NON_CHAT_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
			OPENAI_NON_CHAT_SEGMENT.test(normalized)
		) {
			return true
		}
	}
	return false
}

const OPENAI_RESPONSES_UNSUPPORTED_PREFIXES = ["gpt-audio-", "gpt-5-search-api-"] as const
const OPENAI_RESPONSES_UNSUPPORTED_EXACT = new Set(["gpt-audio", "gpt-5-search-api"])
const OPENAI_RESPONSES_UNSUPPORTED_SEGMENT = /(?:^|-)(?:audio|search)-preview(?:-|$)/

export const isKnownOpenAIResponsesUnsupportedModel = (modelId: string): boolean => {
	for (const candidate of openAIModelFamilyCandidates(modelId)) {
		const normalized = stripOpenAISnapshotSuffix(candidate) ?? candidate
		if (
			OPENAI_RESPONSES_UNSUPPORTED_EXACT.has(normalized) ||
			OPENAI_RESPONSES_UNSUPPORTED_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
			OPENAI_RESPONSES_UNSUPPORTED_SEGMENT.test(normalized)
		) {
			return true
		}
	}
	return false
}

const WORKERS_AI_NON_CHAT_PREFIXES = [
	"@cf/baai/bge-",
	"@cf/openai/whisper",
	"@cf/deepgram/",
	"@cf/myshell-ai/melotts",
	"@cf/stabilityai/",
	"@cf/black-forest-labs/",
	"@cf/leonardo/",
	"@cf/runwayml/",
	"@cf/lykon/",
	"@cf/bytedance/stable-diffusion",
	"@cf/microsoft/resnet-",
	"@cf/meta/llama-guard-",
] as const

const WORKERS_AI_NON_CHAT_SEGMENT =
	/(?:^|[-/])(?:embedding|embeddings|embeddinggemma|reranker|llama-guard|speech-streaming|stable-diffusion|inpainting)(?:[-/.]|$)/i

export const isKnownNonChatWorkersAiModel = (modelId: string): boolean =>
	WORKERS_AI_NON_CHAT_PREFIXES.some((prefix) => modelId.startsWith(prefix)) ||
	WORKERS_AI_NON_CHAT_SEGMENT.test(modelId)

const OPENROUTER_NON_CHAT_PREFIXES = [
	"baai/bge-",
	"intfloat/",
	"sentence-transformers/",
	"thenlper/gte-",
	"voyageai/",
] as const

const OPENROUTER_NON_CHAT_SEGMENT =
	/(?:^|[-/])(?:embed|embedding|embeddings|embeddinggemma|rerank|reranker)(?:[-/.]|$)/i

export const isKnownNonChatOpenRouterModel = (modelId: string): boolean => {
	const baseId = stripVariantSuffix(modelId)
	return (
		OPENROUTER_NON_CHAT_PREFIXES.some((prefix) => baseId.startsWith(prefix)) ||
		OPENROUTER_NON_CHAT_SEGMENT.test(baseId)
	)
}
