import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import {
	ANTHROPIC_DEFAULT_REFUSAL_ERROR,
	ANTHROPIC_SENSITIVE_ERROR,
	DEFAULT_REFUSAL_TEXT,
	OPENAI_COMPLETIONS_CONTENT_FILTER_ERROR,
	OPENAI_INCOMPLETE_CONTENT_FILTER_ERROR,
	isRefusalAssistantMessage,
} from "./Refusals.ts"
import { prepareSdkHeaderIsolation, resolveGuardedFetch } from "./WireTransport.ts"
import type { WireFormatOptions, WrappedStreamOverrides } from "./WireTransport.ts"

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null

const extractMessageRefusalTexts = (item: unknown): ReadonlyArray<string> => {
	if (
		!isObject(item) ||
		!("type" in item) ||
		item.type !== "message" ||
		!("content" in item) ||
		!Array.isArray(item.content)
	) {
		return []
	}
	const texts: Array<string> = []
	for (const part of item.content) {
		if (isObject(part) && "type" in part && part.type === "refusal") {
			texts.push("refusal" in part && typeof part.refusal === "string" ? part.refusal : "")
		}
	}
	return texts
}

const completedResponseRefusalTexts = (response: unknown): ReadonlyArray<string> | null => {
	if (!isObject(response) || !("status" in response) || response.status !== "completed") {
		return []
	}
	if (!("output" in response) || !Array.isArray(response.output)) {
		return null
	}
	return response.output.flatMap(extractMessageRefusalTexts)
}

const isIncompleteContentFilterResponse = (response: unknown): boolean =>
	isObject(response) &&
	"status" in response &&
	response.status === "incomplete" &&
	"incomplete_details" in response &&
	isObject(response.incomplete_details) &&
	"reason" in response.incomplete_details &&
	response.incomplete_details.reason === "content_filter"

const expectedAnthropicRefusalMessage = (
	stopReason: string,
	stopDetails: unknown,
): string | null => {
	if (stopReason === "refusal") {
		const explanation =
			isObject(stopDetails) && "explanation" in stopDetails ? stopDetails.explanation : undefined
		return typeof explanation === "string" && explanation.length > 0
			? explanation
			: ANTHROPIC_DEFAULT_REFUSAL_ERROR
	}
	if (stopReason === "sensitive") {
		return ANTHROPIC_SENSITIVE_ERROR
	}
	return null
}

export const runOpenAIResponsesRefusalGuard = (
	model: Model<"openai-responses">,
	options: StreamOptions | undefined,
	wireOptions: WireFormatOptions | undefined,
	start: (
		overrides: WrappedStreamOverrides,
	) => ReturnType<typeof createAssistantMessageEventStream>,
) => {
	const completedRefusalTexts: Array<string> = []
	let completedWithRefusal = false
	let finalRefusalTexts: ReadonlyArray<string> = []
	let sawIncompleteContentFilter = false
	let sawStreamError = false
	const upstreamOnEvent = options?.onProviderStreamEvent
	const isolation = prepareSdkHeaderIsolation("openai-responses", options, wireOptions)
	const inner = start({
		fetch: resolveGuardedFetch(model, options, wireOptions, isolation.suppressedLowerNames),
		...(isolation.headersOverride === undefined ? {} : { headers: isolation.headersOverride }),
		onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
			if (isObject(data) && "type" in data) {
				if (data.type === "response.output_item.done" && "item" in data) {
					const texts = extractMessageRefusalTexts(data.item)
					if (texts.length > 0) {
						completedRefusalTexts.push(...texts)
					}
				} else if (data.type === "response.completed" && "response" in data) {
					const texts = completedResponseRefusalTexts(data.response)
					finalRefusalTexts = texts ?? completedRefusalTexts
					completedWithRefusal = finalRefusalTexts.length > 0
					sawIncompleteContentFilter = false
				} else if (data.type === "response.incomplete" && "response" in data) {
					sawIncompleteContentFilter = isIncompleteContentFilterResponse(data.response)
				} else if (data.type === "error") {
					sawStreamError = true
				}
			}
			await upstreamOnEvent?.(data, eventModel)
		},
	})
	const outer = createAssistantMessageEventStream()
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "done" && completedWithRefusal && event.message.stopReason === "stop") {
					const refusalText = finalRefusalTexts.filter((text) => text.length > 0).join("")
					outer.push({
						type: "error",
						reason: "error",
						error: {
							...event.message,
							content: refusalText.length > 0 ? [{ type: "text", text: refusalText }] : [],
							stopReason: "error",
							rawStopReason: "refusal",
							errorMessage: DEFAULT_REFUSAL_TEXT,
						},
					})
				} else if (event.type === "done" && isRefusalAssistantMessage(event.message)) {
					const { rawStopReason: _dropped, ...rest } = event.message
					outer.push({ ...event, message: rest })
				} else if (event.type === "error" && isRefusalAssistantMessage(event.error)) {
					const isConfirmedIncompleteRefusal =
						event.reason === "error" &&
						event.error.stopReason === "error" &&
						sawIncompleteContentFilter &&
						!sawStreamError &&
						event.error.rawStopReason === "incomplete.content_filter" &&
						event.error.errorMessage === OPENAI_INCOMPLETE_CONTENT_FILTER_ERROR
					if (isConfirmedIncompleteRefusal) {
						outer.push(event)
					} else {
						const { rawStopReason: _dropped, ...rest } = event.error
						outer.push({ ...event, error: rest })
					}
				} else {
					outer.push(event)
				}
			}
		} finally {
			outer.end()
		}
	})()
	return outer
}

export const runAnthropicMessagesRefusalGuard = (
	model: Model<"anthropic-messages">,
	options: StreamOptions | undefined,
	wireOptions: WireFormatOptions | undefined,
	start: (
		overrides: WrappedStreamOverrides,
	) => ReturnType<typeof createAssistantMessageEventStream>,
) => {
	let sawMessageStop = false
	let sawStreamError = false
	let expectedRefusalErrorMessage: string | null = null
	const upstreamOnEvent = options?.onProviderStreamEvent
	const isolation = prepareSdkHeaderIsolation("anthropic-messages", options, wireOptions)
	const inner = start({
		fetch: resolveGuardedFetch(model, options, wireOptions, isolation.suppressedLowerNames),
		...(isolation.headersOverride === undefined ? {} : { headers: isolation.headersOverride }),
		onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
			if (isObject(data) && "type" in data) {
				if (data.type === "message_delta" && "delta" in data && isObject(data.delta)) {
					if ("stop_reason" in data.delta && typeof data.delta.stop_reason === "string") {
						expectedRefusalErrorMessage = expectedAnthropicRefusalMessage(
							data.delta.stop_reason,
							"stop_details" in data.delta ? data.delta.stop_details : undefined,
						)
					}
				} else if (data.type === "message_stop") {
					sawMessageStop = true
				} else if (data.type === "error") {
					sawStreamError = true
				}
			}
			await upstreamOnEvent?.(data, eventModel)
		},
	})
	const outer = createAssistantMessageEventStream()
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "error" && isRefusalAssistantMessage(event.error)) {
					const isConfirmedRefusal =
						event.reason === "error" &&
						event.error.stopReason === "error" &&
						sawMessageStop &&
						!sawStreamError &&
						expectedRefusalErrorMessage !== null &&
						event.error.errorMessage === expectedRefusalErrorMessage
					if (isConfirmedRefusal) {
						outer.push(
							event.error.rawStopReason === "sensitive"
								? event
								: {
										...event,
										error: { ...event.error, errorMessage: ANTHROPIC_DEFAULT_REFUSAL_ERROR },
									},
						)
					} else {
						const { rawStopReason: _dropped, ...rest } = event.error
						outer.push({ ...event, error: rest })
					}
				} else if (event.type === "done" && isRefusalAssistantMessage(event.message)) {
					const { rawStopReason: _dropped, ...rest } = event.message
					outer.push({ ...event, message: rest })
				} else {
					outer.push(event)
				}
			}
		} finally {
			outer.end()
		}
	})()
	return outer
}

export const runOpenAICompletionsRefusalGuard = (
	model: Model<"openai-completions">,
	options: StreamOptions | undefined,
	wireOptions: WireFormatOptions | undefined,
	start: (
		overrides: WrappedStreamOverrides,
	) => ReturnType<typeof createAssistantMessageEventStream>,
) => {
	const refusalChunks: Array<string> = []
	let sawRefusalDelta = false
	let sawContentFilter = false
	let sawStreamError = false
	const upstreamOnEvent = options?.onProviderStreamEvent
	const isolation = prepareSdkHeaderIsolation("openai-completions", options, wireOptions)
	const inner = start({
		fetch: resolveGuardedFetch(model, options, wireOptions, isolation.suppressedLowerNames),
		...(isolation.headersOverride === undefined ? {} : { headers: isolation.headersOverride }),
		onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
			if (isObject(data)) {
				if ("error" in data && data.error !== null && data.error !== undefined) {
					sawStreamError = true
				}
				if ("choices" in data && Array.isArray(data.choices)) {
					const first: unknown = data.choices[0]
					if (isObject(first)) {
						if ("finish_reason" in first && typeof first.finish_reason === "string") {
							sawContentFilter = first.finish_reason === "content_filter"
						}
						if ("delta" in first && isObject(first.delta) && "refusal" in first.delta) {
							if (typeof first.delta.refusal === "string" && first.delta.refusal.length > 0) {
								sawRefusalDelta = true
								refusalChunks.push(first.delta.refusal)
							}
						}
					}
				}
			}
			await upstreamOnEvent?.(data, eventModel)
		},
	})
	const outer = createAssistantMessageEventStream()
	void (async () => {
		try {
			for await (const event of inner) {
				if (
					event.type === "done" &&
					sawRefusalDelta &&
					!sawStreamError &&
					(event.message.stopReason === "stop" || event.message.stopReason === "length")
				) {
					const refusalText = refusalChunks.join("")
					outer.push({
						type: "error",
						reason: "error",
						error: {
							...event.message,
							content: refusalText.length > 0 ? [{ type: "text", text: refusalText }] : [],
							stopReason: "error",
							rawStopReason: "refusal",
							errorMessage: DEFAULT_REFUSAL_TEXT,
						},
					})
				} else if (event.type === "done" && isRefusalAssistantMessage(event.message)) {
					const { rawStopReason: _dropped, ...rest } = event.message
					outer.push({ ...event, message: rest })
				} else if (event.type === "error" && isRefusalAssistantMessage(event.error)) {
					const isConfirmedContentFilter =
						event.reason === "error" &&
						event.error.stopReason === "error" &&
						sawContentFilter &&
						!sawStreamError &&
						event.error.rawStopReason === "content_filter" &&
						event.error.errorMessage === OPENAI_COMPLETIONS_CONTENT_FILTER_ERROR
					if (isConfirmedContentFilter) {
						outer.push(event)
					} else {
						const { rawStopReason: _dropped, ...rest } = event.error
						outer.push({ ...event, error: rest })
					}
				} else {
					outer.push(event)
				}
			}
		} finally {
			outer.end()
		}
	})()
	return outer
}
