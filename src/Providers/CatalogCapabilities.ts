/** Rebuild runtime model details from the generated capability and pricing tables. */

import type {
	AnthropicMessagesCompat,
	Model,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
} from "@earendil-works/pi-ai"
import {
	ANTHROPIC_COMPATS,
	MODEL_COSTS,
	MODEL_INPUT_LIMITS,
	OPENAI_COMPLETIONS_COMPATS,
	OPENAI_RESPONSES_COMPATS,
	THINKING_LEVEL_MAPS,
} from "./CatalogCapabilities.generated.ts"
import type {
	IndexedInputLimits,
	IndexedThinkingLevelMap,
} from "./CatalogCapabilities.generated.ts"
import type { CatalogIndexEntry } from "./CatalogIndex.ts"
import type { WireFormat } from "./Types.ts"

export const ZERO_COST: Model<WireFormat>["cost"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
}

export const getIndexedCost = (index: number): Model<WireFormat>["cost"] | undefined => {
	const tuple = MODEL_COSTS[index]
	if (tuple === undefined) {
		return undefined
	}
	const [input, output, cacheRead, cacheWrite, tiers, imageOutput] = tuple
	const tierRates = tiers?.map(([inputTokensAbove, tierIn, tierOut, tierRead, tierWrite]) => ({
		inputTokensAbove,
		input: tierIn,
		output: tierOut,
		cacheRead: tierRead,
		cacheWrite: tierWrite,
	}))
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(imageOutput === undefined ? {} : { imageOutput }),
		...(tierRates === undefined ? {} : { tiers: tierRates }),
	}
}

const getIndexedThinkingLevelMap = (index: number): IndexedThinkingLevelMap | undefined =>
	index >= 0 ? THINKING_LEVEL_MAPS[index] : undefined

const getIndexedInputLimits = (index: number): IndexedInputLimits | undefined =>
	index >= 0 ? MODEL_INPUT_LIMITS[index] : undefined

const getIndexedAnthropicCompat = (index: number): AnthropicMessagesCompat | undefined =>
	index >= 0 ? ANTHROPIC_COMPATS[index] : undefined

const getIndexedOpenAIResponsesCompat = (index: number): OpenAIResponsesCompat | undefined =>
	index >= 0 ? OPENAI_RESPONSES_COMPATS[index] : undefined

export const getIndexedOpenAICompletionsCompat = (
	index: number,
): OpenAICompletionsCompat | undefined =>
	index >= 0 ? OPENAI_COMPLETIONS_COMPATS[index] : undefined

export interface HydrateIndexedModelOptions {
	readonly provider: string
	readonly id?: string
	readonly baseUrl: string
	readonly formatOverride?: WireFormat
	readonly costOverride?: Model<WireFormat>["cost"]
	readonly anthropicCompatOverride?: AnthropicMessagesCompat
	readonly openAIResponsesCompatOverride?: OpenAIResponsesCompat
	readonly openAICompletionsCompatOverride?: OpenAICompletionsCompat
	readonly headers?: Record<string, string>
}

export const hydrateIndexedModel = (
	entry: CatalogIndexEntry,
	options: HydrateIndexedModelOptions,
): Model<WireFormat> => {
	const format = options.formatOverride ?? entry.api
	const thinkingLevelMap = getIndexedThinkingLevelMap(entry.thinkingLevelMapIndex)
	const inputLimits = getIndexedInputLimits(entry.inputLimitsIndex)
	const id = options.id ?? entry.id
	const base = {
		id,
		name: id,
		provider: options.provider,
		baseUrl: options.baseUrl,
		reasoning: entry.reasoning,
		input: [...entry.input],
		cost: options.costOverride ?? getIndexedCost(entry.costIndex) ?? ZERO_COST,
		contextWindow: entry.contextWindow,
		maxTokens: entry.maxTokens,
		...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
		...(inputLimits === undefined ? {} : { inputLimits }),
		...(options.headers === undefined ? {} : { headers: options.headers }),
	}
	switch (format) {
		case "anthropic-messages": {
			const compat =
				options.anthropicCompatOverride ??
				(entry.api === "anthropic-messages"
					? getIndexedAnthropicCompat(entry.compatIndex)
					: undefined)
			return {
				...base,
				api: "anthropic-messages",
				...(compat === undefined ? {} : { compat }),
			}
		}
		case "openai-responses": {
			const compat =
				options.openAIResponsesCompatOverride ??
				(entry.api === "openai-responses"
					? getIndexedOpenAIResponsesCompat(entry.compatIndex)
					: undefined)
			return {
				...base,
				api: "openai-responses",
				...(compat === undefined ? {} : { compat }),
			}
		}
		case "openai-completions": {
			const compat =
				options.openAICompletionsCompatOverride ??
				(entry.api === "openai-completions"
					? getIndexedOpenAICompletionsCompat(entry.compatIndex)
					: undefined)
			return {
				...base,
				api: "openai-completions",
				...(compat === undefined ? {} : { compat }),
			}
		}
	}
}
