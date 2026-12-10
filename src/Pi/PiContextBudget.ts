import type { Api, Model } from "@earendil-works/pi-ai"
import type { Models } from "@earendil-works/pi-ai/models"
import { MAX_MODEL_OUTPUT_TOKENS } from "../Protocol/Limits.ts"

export const PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW = 65_536

export const PI_DEFAULT_MAX_OUTPUT_TOKENS = MAX_MODEL_OUTPUT_TOKENS

export const PI_HARNESS_SETTINGS = {
	compaction: {
		backgroundTokens: 0,
	},
	stream: { maxRetries: 0 },
	retry: { enabled: false, maxRetries: 0 },
} as const

const capped = <TApi extends Api>(model: Model<TApi>): Model<TApi> =>
	model.maxTokens <= PI_DEFAULT_MAX_OUTPUT_TOKENS
		? model
		: { ...model, maxTokens: PI_DEFAULT_MAX_OUTPUT_TOKENS }

/** pi-ai reserves `model.maxTokens` for every request; Pi asks for at most the default output cap. */
export const capOutputTokens = <M extends Models>(models: M): M => {
	const bounded: M = {
		...models,
		stream: (model, context, options) => models.stream(capped(model), context, options),
		streamSimple: (model, context, options) => models.streamSimple(capped(model), context, options),
		complete: (model, context, options) => bounded.stream(model, context, options).result(),
		completeSimple: (model, context, options) =>
			bounded.streamSimple(model, context, options).result(),
	}
	return bounded
}
