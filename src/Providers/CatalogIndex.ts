/** Compact runtime indexes for the generated provider catalog. */

import {
	ANTHROPIC_NON_CHAT_IDS,
	CLOUDFLARE_AI_GATEWAY_NON_CHAT_IDS,
	CLOUDFLARE_AI_GATEWAY_ROWS,
	CLOUDFLARE_WORKERS_AI_NON_CHAT_IDS,
	CLOUDFLARE_WORKERS_AI_ROWS,
	OPENAI_NON_CHAT_IDS,
	OPENROUTER_NON_CHAT_IDS,
	OPENROUTER_ROWS,
} from "./CatalogIndex.generated.ts"
import type { CatalogRow } from "./CatalogIndex.generated.ts"
import type { WireFormat } from "./Types.ts"

export { PI_CATALOG_SOURCE } from "./CatalogIndex.generated.ts"

export interface CatalogIndexEntry {
	readonly id: string
	readonly api: WireFormat
	readonly contextWindow: number
	readonly maxTokens: number
	readonly reasoning: boolean
	readonly input: ReadonlyArray<"text" | "image">
	readonly costIndex: number
	readonly thinkingLevelMapIndex: number
	readonly compatIndex: number
	readonly inputLimitsIndex: number
}

const decodeApi = (flags: number): WireFormat => {
	const code = flags & 3
	if (code === 1) {
		return "anthropic-messages"
	}
	if (code === 2) {
		return "openai-responses"
	}
	return "openai-completions"
}

const TEXT_ONLY_INPUT: ReadonlyArray<"text" | "image"> = ["text"]
const TEXT_AND_IMAGE_INPUT: ReadonlyArray<"text" | "image"> = ["text", "image"]

const toEntryMap = (rows: ReadonlyArray<CatalogRow>): ReadonlyMap<string, CatalogIndexEntry> =>
	new Map(
		rows.map(([id, contextWindow, maxTokens, flags, costIndex, tlmIdx, compatIdx, limIdx]) => [
			id,
			{
				id,
				api: decodeApi(flags),
				contextWindow,
				maxTokens,
				reasoning: (flags & 4) !== 0,
				input: (flags & 8) !== 0 ? TEXT_AND_IMAGE_INPUT : TEXT_ONLY_INPUT,
				costIndex,
				thinkingLevelMapIndex: tlmIdx ?? -1,
				compatIndex: compatIdx ?? -1,
				inputLimitsIndex: limIdx ?? -1,
			},
		]),
	)

let openRouterIndexCache: ReadonlyMap<string, CatalogIndexEntry> | undefined
let cloudflareAiGatewayIndexCache: ReadonlyMap<string, CatalogIndexEntry> | undefined
let cloudflareWorkersAiIndexCache: ReadonlyMap<string, CatalogIndexEntry> | undefined
let nonChatIndexCache: ReadonlyMap<string, ReadonlySet<string>> | undefined

export const getOpenRouterCatalogIndex = (): ReadonlyMap<string, CatalogIndexEntry> => {
	openRouterIndexCache ??= toEntryMap(OPENROUTER_ROWS)
	return openRouterIndexCache
}

export const getCloudflareAiGatewayCatalogIndex = (): ReadonlyMap<string, CatalogIndexEntry> => {
	cloudflareAiGatewayIndexCache ??= toEntryMap(CLOUDFLARE_AI_GATEWAY_ROWS)
	return cloudflareAiGatewayIndexCache
}

export const getCloudflareWorkersAiCatalogIndex = (): ReadonlyMap<string, CatalogIndexEntry> => {
	cloudflareWorkersAiIndexCache ??= toEntryMap(CLOUDFLARE_WORKERS_AI_ROWS)
	return cloudflareWorkersAiIndexCache
}

export const getOpenRouterCatalogEntry = (modelId: string): CatalogIndexEntry | undefined =>
	getOpenRouterCatalogIndex().get(modelId)

export const getCloudflareAiGatewayCatalogEntry = (
	modelId: string,
): CatalogIndexEntry | undefined => getCloudflareAiGatewayCatalogIndex().get(modelId)

export const getCloudflareWorkersAiCatalogEntry = (
	modelId: string,
): CatalogIndexEntry | undefined => getCloudflareWorkersAiCatalogIndex().get(modelId)

const getNonChatIndex = (): ReadonlyMap<string, ReadonlySet<string>> => {
	nonChatIndexCache ??= new Map<string, ReadonlySet<string>>([
		["openai", new Set(OPENAI_NON_CHAT_IDS)],
		["anthropic", new Set(ANTHROPIC_NON_CHAT_IDS)],
		["openrouter", new Set(OPENROUTER_NON_CHAT_IDS)],
		["cloudflare-ai-gateway", new Set(CLOUDFLARE_AI_GATEWAY_NON_CHAT_IDS)],
		["cloudflare-workers-ai", new Set(CLOUDFLARE_WORKERS_AI_NON_CHAT_IDS)],
	])
	return nonChatIndexCache
}

export const getKnownNonChatModelIds = (providerId: string): ReadonlySet<string> | undefined =>
	getNonChatIndex().get(providerId)

export const isKnownNonChatModel = (providerId: string, modelId: string): boolean =>
	getNonChatIndex().get(providerId)?.has(modelId) === true
