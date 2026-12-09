import type { ProviderStreams } from "@earendil-works/pi-ai"
import * as anthropicMessages from "@earendil-works/pi-ai/api/anthropic-messages"
import * as openAICompletions from "@earendil-works/pi-ai/api/openai-completions"
import * as openAIResponses from "@earendil-works/pi-ai/api/openai-responses"
import { hasApi } from "@earendil-works/pi-ai/models"
import { orderedResponsesToolContent } from "./ResponsesToolContent.ts"
import type { WireFormat } from "./Types.ts"
import {
	runAnthropicMessagesRefusalGuard,
	runOpenAICompletionsRefusalGuard,
	runOpenAIResponsesRefusalGuard,
} from "./WireRefusalGuards.ts"
import { mismatchedApiStream, rejectedStream, validateModelEndpoint } from "./WireTransport.ts"
import type { WireFormatOptions } from "./WireTransport.ts"

export type { WireFormatOptions }

const createAnthropicMessagesWire = (wireOptions?: WireFormatOptions): ProviderStreams => ({
	stream: (model, context, options) => {
		if (!hasApi(model, "anthropic-messages")) {
			return mismatchedApiStream(model, "anthropic-messages")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		return runAnthropicMessagesRefusalGuard(model, options, wireOptions, (overrides) =>
			anthropicMessages.stream(model, context, { ...options, ...overrides }),
		)
	},
	streamSimple: (model, context, options) => {
		if (!hasApi(model, "anthropic-messages")) {
			return mismatchedApiStream(model, "anthropic-messages")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		return runAnthropicMessagesRefusalGuard(model, options, wireOptions, (overrides) =>
			anthropicMessages.streamSimple(model, context, { ...options, ...overrides }),
		)
	},
})

export const createOpenAIResponsesWire = (wireOptions?: WireFormatOptions): ProviderStreams => ({
	stream: (model, context, options) => {
		if (!hasApi(model, "openai-responses")) {
			return mismatchedApiStream(model, "openai-responses")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		const onPayload = orderedResponsesToolContent(context, options?.onPayload)
		return runOpenAIResponsesRefusalGuard(model, options, wireOptions, (overrides) =>
			openAIResponses.stream(model, context, {
				...options,
				...overrides,
				...(onPayload === undefined ? {} : { onPayload }),
			}),
		)
	},
	streamSimple: (model, context, options) => {
		if (!hasApi(model, "openai-responses")) {
			return mismatchedApiStream(model, "openai-responses")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		const onPayload = orderedResponsesToolContent(context, options?.onPayload)
		return runOpenAIResponsesRefusalGuard(model, options, wireOptions, (overrides) =>
			openAIResponses.streamSimple(model, context, {
				...options,
				...overrides,
				...(onPayload === undefined ? {} : { onPayload }),
			}),
		)
	},
})

export const createOpenAICompletionsWire = (wireOptions?: WireFormatOptions): ProviderStreams => ({
	stream: (model, context, options) => {
		if (!hasApi(model, "openai-completions")) {
			return mismatchedApiStream(model, "openai-completions")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		return runOpenAICompletionsRefusalGuard(model, options, wireOptions, (overrides) =>
			openAICompletions.stream(model, context, { ...options, ...overrides }),
		)
	},
	streamSimple: (model, context, options) => {
		if (!hasApi(model, "openai-completions")) {
			return mismatchedApiStream(model, "openai-completions")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		return runOpenAICompletionsRefusalGuard(model, options, wireOptions, (overrides) =>
			openAICompletions.streamSimple(model, context, { ...options, ...overrides }),
		)
	},
})

export const createWireFormatStreams = (
	format: WireFormat,
	wireOptions?: WireFormatOptions,
): ProviderStreams => {
	switch (format) {
		case "anthropic-messages":
			return createAnthropicMessagesWire(wireOptions)
		case "openai-responses":
			return createOpenAIResponsesWire(wireOptions)
		case "openai-completions":
			return createOpenAICompletionsWire(wireOptions)
	}
}
