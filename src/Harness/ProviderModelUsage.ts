import { utf8ByteLength } from "@earendil-works/chord/output"
import { createProviderModels, modelPriceEvidence } from "../Providers/Runtime.ts"
import { DEFAULT_REFUSAL_TEXT } from "../Providers/Refusals.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { emptyTokenCounts } from "../Protocol/Usage.ts"
import { MAX_NATIVE_REQUEST_BYTES } from "../Protocol/Native.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_QUERY_INTEGER } from "../Protocol/Limits.ts"
import type { ModelPricingSnapshot } from "../Protocol/Pricing.ts"
import * as Schema from "effect/Schema"
import * as Sse from "effect/encoding/Sse"
import { requestCost, snapshotRequestPricing } from "../Pi/PiRequestPricing.ts"

export type MeteredProvider = "openai" | "anthropic"
/** Provider search fee per server-side web search request ($0.01 = 10,000 micro-USD, C11). */
export const WEB_SEARCH_REQUEST_MICRO_USD = 10_000
export type ProviderTokenCounts = { [K in keyof typeof emptyTokenCounts]: number } & {
	readonly web_search_requests?: number
}
type MeteredWire = MeteredProvider | "openai-completions"
export type MeteredReplyEnding =
	| { readonly type: "normal" | "output_limit" }
	| { readonly type: "refusal"; readonly text: string; readonly truncated?: true }

const isObject = Schema.is(Schema.JsonObject)
const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const encode = new TextEncoder()

const catalogConfig = { env: {} }
let catalog: ReturnType<typeof createProviderModels> | undefined
export const MODEL_SPEND_REFUSAL_MESSAGE =
	"Checkfu blocked this model request under the Session spend limit."

export const modelSpendRefusalResponse = () =>
	Response.json(
		{
			type: "error",
			error: {
				type: "permission_error",
				message: MODEL_SPEND_REFUSAL_MESSAGE,
			},
		},
		{ status: 403, headers: { "x-should-retry": "false" } },
	)

export const rejectedCredentialResponse = () =>
	Response.json(
		{
			type: "error",
			error: {
				type: "authentication_error",
				message: "The model provider rejected the credential.",
			},
		},
		{ status: 401, headers: { "x-should-retry": "false" } },
	)

export const providerModelPrice = (provider: string, model: string): ModelPricingSnapshot => {
	catalog ??= createProviderModels(catalogConfig)
	const entry = catalog.getModel(provider, model)
	return entry === undefined
		? { type: "unknown", reason: "unlisted_model" }
		: snapshotRequestPricing(entry, modelPriceEvidence(catalogConfig, entry))
}

export const modelRequestCost = (
	pricing: ModelPricingSnapshot,
	counts: ProviderTokenCounts | undefined,
) => {
	const base = requestCost(
		pricing,
		counts === undefined
			? null
			: {
					input: counts.input_tokens,
					output: counts.output_tokens,
					cacheRead: counts.cache_read_input_tokens,
					cacheWrite: counts.cache_creation_input_tokens,
					cacheWrite1h: counts.cache_creation_1h_input_tokens,
					totalTokens:
						counts.input_tokens +
						counts.output_tokens +
						counts.cache_read_input_tokens +
						counts.cache_creation_input_tokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
	)
	const searchRequests = counts?.web_search_requests ?? 0
	if (
		searchRequests > 0 &&
		(base.type === "catalog_estimate" || base.type === "provider_reported")
	) {
		return {
			type: base.type,
			micro_usd: base.micro_usd + searchRequests * WEB_SEARCH_REQUEST_MICRO_USD,
		}
	}
	return base
}

const tokenCount = (value: unknown): number | undefined =>
	typeof value === "number" &&
	Number.isSafeInteger(value) &&
	value >= 0 &&
	value <= MAX_QUERY_INTEGER
		? value
		: undefined

const openAICounts = (
	inputTokens: unknown,
	outputTokens: unknown,
	details: unknown,
	webSearchRequests = 0,
): ProviderTokenCounts | undefined => {
	if (details !== undefined && details !== null && !isObject(details)) {
		return undefined
	}
	const input = tokenCount(inputTokens)
	const output = tokenCount(outputTokens)
	const cached = optionalTokenCount(details?.["cached_tokens"])
	return input === undefined || output === undefined || cached === undefined || cached > input
		? undefined
		: {
				...emptyTokenCounts,
				input_tokens: input - cached,
				output_tokens: output,
				cache_read_input_tokens: cached,
				...(webSearchRequests > 0 ? { web_search_requests: webSearchRequests } : {}),
			}
}

const chatCompletionCounts = (usage: Schema.JsonObject) =>
	openAICounts(usage["prompt_tokens"], usage["completion_tokens"], usage["prompt_tokens_details"])

const optionalTokenCount = (value: unknown): number | undefined =>
	value === undefined || value === null ? 0 : tokenCount(value)

const anthropicCounts = (
	usage: Schema.JsonObject,
	output: number | undefined,
): ProviderTokenCounts | undefined => {
	const input = tokenCount(usage["input_tokens"])
	const read = optionalTokenCount(usage["cache_read_input_tokens"])
	const totalWrite = optionalTokenCount(usage["cache_creation_input_tokens"])
	const creation = usage["cache_creation"]
	if (creation !== undefined && creation !== null && !isObject(creation)) {
		return undefined
	}
	const longWrite = optionalTokenCount(creation?.["ephemeral_1h_input_tokens"])
	const shortWrite = creation?.["ephemeral_5m_input_tokens"]
	if (
		input === undefined ||
		output === undefined ||
		read === undefined ||
		totalWrite === undefined ||
		longWrite === undefined ||
		longWrite > totalWrite ||
		(shortWrite !== undefined && tokenCount(shortWrite) !== totalWrite - longWrite)
	) {
		return undefined
	}
	const serverToolUse = usage["server_tool_use"]
	const webSearchRequests = isObject(serverToolUse)
		? optionalTokenCount(serverToolUse["web_search_requests"])
		: 0
	return {
		...emptyTokenCounts,
		input_tokens: input,
		output_tokens: output,
		cache_read_input_tokens: read,
		cache_creation_input_tokens: totalWrite,
		cache_creation_5m_input_tokens: totalWrite - longWrite,
		cache_creation_1h_input_tokens: longWrite,
		...(webSearchRequests !== undefined && webSearchRequests > 0
			? { web_search_requests: webSearchRequests }
			: {}),
	}
}

const makeEventReader = () => {
	let payload = ""
	const parser = Sse.makeParser(
		(event) => {
			if (event._tag === "Event") {
				payload = event.data
			}
		},
		{ maxEventSize: MAX_NATIVE_REQUEST_BYTES },
	)
	return (frame: string): Schema.JsonObject | "done" | undefined => {
		payload = ""
		const invalid = parser.feed(frame)
		if (invalid !== undefined) {
			throw invalid
		}
		if (payload === "") {
			return undefined
		}
		return payload.trim() === "[DONE]" ? "done" : decodeObject(payload)
	}
}

const namedFrame = (type: string, event: Schema.JsonObject) =>
	encode.encode(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`)

const withFields = (object: Schema.JsonObject, fields: Schema.JsonObject): Schema.JsonObject =>
	Object.fromEntries<Schema.Json>([...Object.entries(object), ...Object.entries(fields)])

const refusalEnding = (text = "", wasShortened = false): MeteredReplyEnding => {
	const blank = text.trim().length === 0
	const bounded = blank ? DEFAULT_REFUSAL_TEXT : truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
	return {
		type: "refusal",
		text: bounded,
		...(wasShortened || (!blank && bounded !== text) ? { truncated: true } : {}),
	}
}

const responseRefusal = (type: string, response: Schema.JsonObject) => {
	if (type === "response.incomplete" && response["status"] === "incomplete") {
		const details = response["incomplete_details"]
		return isObject(details) && details["reason"] === "content_filter" ? refusalEnding() : undefined
	}
	const output = response["output"]
	if (
		type !== "response.completed" ||
		response["status"] !== "completed" ||
		!Array.isArray(output)
	) {
		return undefined
	}
	const refusals = (output as ReadonlyArray<unknown>).flatMap((item) => {
		if (!isObject(item) || item["type"] !== "message" || item["role"] !== "assistant") {
			return []
		}
		const content = item["content"]
		return Array.isArray(content)
			? (content as ReadonlyArray<unknown>).flatMap((part) =>
					isObject(part) && part["type"] === "refusal" && typeof part["refusal"] === "string"
						? [part["refusal"]]
						: [],
				)
			: []
	})
	return refusals.length === 0 ? undefined : refusalEnding(refusals.join(""))
}

export const stoppedAfterProviderRefusal = () =>
	Response.json(
		{ type: "error", error: { type: "invalid_request_error", message: DEFAULT_REFUSAL_TEXT } },
		{ status: 400, headers: { "x-should-retry": "false" } },
	)

export const meteredModelStream = (
	body: ReadableStream<Uint8Array>,
	provider: MeteredWire,
	options: {
		readonly active: () => boolean
		readonly signal: AbortSignal
		readonly event?: (event: Schema.JsonObject) => void
		readonly projectEvent?: (event: Schema.JsonObject) => Schema.JsonObject | undefined
		readonly complete?: (ending: MeteredReplyEnding) => void | Promise<void>
		readonly projectOutputLimit?: true
	},
	settle: (counts?: ProviderTokenCounts) => Promise<void>,
) => {
	const upstream = body.getReader()
	let cancelled = false
	let abort: (() => void) | undefined
	const cancelUpstream = () => {
		void upstream.cancel().catch(() => undefined)
	}
	const stop = () => {
		if (abort !== undefined) {
			options.signal.removeEventListener("abort", abort)
		}
		cancelUpstream()
	}
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
	const lineBreak = /[\r\n]/g
	const eventFrom = makeEventReader()
	let buffered = ""
	let scanned = 0
	let lineStart = 0
	let frameBytes = 0
	let started = false
	let ended = false
	let skipLineFeed = false
	let usage: Schema.JsonObject = {}
	let messageStarted = false
	let providerFailed = false
	let sawTerminalDelta = false
	let chatStopReason: string | undefined
	let chatFailed = false
	let chatRefusal = ""
	let chatRefusalTruncated = false
	let chatRefusalHasText = false
	let terminalOutput: number | undefined
	const isChatCompletion = provider === "openai-completions"
	const nextFrame = async () => {
		for (;;) {
			if (!started && buffered.length > 0) {
				started = true
				lineStart = buffered.startsWith("\uFEFF") ? 1 : 0
			}
			if (skipLineFeed && scanned === 0 && buffered.startsWith("\n")) {
				buffered = buffered.slice(1)
				skipLineFeed = false
			}
			while (scanned < buffered.length) {
				if (skipLineFeed) {
					skipLineFeed = false
					if (buffered[scanned] === "\n") {
						scanned += 1
						lineStart = scanned
						continue
					}
				}
				lineBreak.lastIndex = scanned
				const match = lineBreak.exec(buffered)
				const lineEnd = match?.index ?? buffered.length
				frameBytes += utf8ByteLength(buffered.slice(scanned, lineEnd))
				if (frameBytes > MAX_NATIVE_REQUEST_BYTES) {
					throw new Error("The provider sent an oversized stream frame.")
				}
				scanned = lineEnd
				if (match === null) {
					break
				}
				const newline = match[0]
				const blank = scanned === lineStart
				if (newline === "\r") {
					if (buffered[scanned + 1] === "\n") {
						scanned += 1
					} else {
						skipLineFeed = scanned + 1 === buffered.length
					}
				}
				// Charge a complete CRLF for every CR so a split delimiter has the same limit.
				frameBytes += newline === "\r" ? 2 : 1
				if (frameBytes > MAX_NATIVE_REQUEST_BYTES) {
					throw new Error("The provider sent an oversized stream frame.")
				}
				scanned += 1
				lineStart = scanned
				if (blank) {
					const frame = buffered.slice(0, lineStart).replaceAll(/\r(?!\n)/gu, "\r\n")
					const bytes = encode.encode(frame)
					buffered = buffered.slice(lineStart)
					scanned = 0
					lineStart = 0
					frameBytes = 0
					return { frame, bytes }
				}
			}
			if (ended) {
				if (buffered.trim() !== "") {
					throw new Error("The provider ended a partial stream frame.")
				}
				return undefined
			}
			const read = await upstream.read()
			ended = read.done === true
			buffered += ended ? decoder.decode() : decoder.decode(read.value, { stream: true })
		}
	}
	const publishTerminal = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		frames: ReadonlyArray<Uint8Array>,
		counts: ProviderTokenCounts | undefined,
		ending?: MeteredReplyEnding,
	) => {
		await settle(counts)
		if (cancelled) {
			return
		}
		if (!options.active()) {
			throw new Error("The engine step has ended.")
		}
		if (ending !== undefined) {
			await options.complete?.(ending)
			if (cancelled) {
				return
			}
			if (!options.active()) {
				throw new Error("The engine step has ended.")
			}
		}
		for (const bytes of frames) {
			controller.enqueue(bytes)
		}
		controller.close()
		stop()
	}
	const observeChatFrame = (event: Schema.JsonObject) => {
		const error = event["error"]
		chatFailed ||= event["type"] === "error" || (error !== undefined && error !== null)
		if (isObject(event["usage"])) {
			usage = event["usage"]
		}
		const choices = event["choices"]
		let hasFinishReason = false
		if (Array.isArray(choices)) {
			for (const choice of choices as ReadonlyArray<unknown>) {
				if (!isObject(choice)) {
					chatStopReason = undefined
					continue
				}
				const delta = choice["delta"]
				if (isObject(delta) && typeof delta["refusal"] === "string") {
					chatRefusalHasText ||= delta["refusal"].trim().length > 0
					// Freeze the prefix after clipping, even if dropping a surrogate leaves room.
					if (!chatRefusalTruncated) {
						const text = chatRefusal + delta["refusal"]
						chatRefusal = truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
						chatRefusalTruncated = chatRefusal !== text
					}
				}
				const reason = choice["finish_reason"]
				hasFinishReason ||= typeof reason === "string"
				chatStopReason = typeof reason === "string" ? reason : undefined
			}
		}
		return hasFinishReason
	}
	const finishChat = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		frame: Uint8Array,
		initial: Schema.JsonObject,
	) => {
		// A client can close on finish_reason. Retain the terminal frames until the
		// provider's following usage trailer has been read and its receipt settled.
		const tail = [frame]
		let tailBytes = frame.byteLength
		let doneFrame = false
		const capped = chatStopReason === "length"
		for (;;) {
			const next = await nextFrame()
			if (cancelled) {
				return
			}
			if (!options.active()) {
				throw new Error("The engine step has ended.")
			}
			if (next === undefined) {
				break
			}
			tailBytes += next.bytes.byteLength
			if (tailBytes > MAX_NATIVE_REQUEST_BYTES) {
				throw new Error("The provider sent an oversized stream tail.")
			}
			tail.push(next.bytes)
			const event = eventFrom(next.frame)
			if (event === "done") {
				doneFrame = true
				break
			}
			if (event !== undefined) {
				options.event?.(event)
				observeChatFrame(event)
			}
		}
		const explicitRefusal =
			chatRefusal.length > 0 && (chatStopReason === "stop" || chatStopReason === "length")
		const outputLimited = capped && chatStopReason === "length" && !chatFailed && !explicitRefusal
		const choices = initial["choices"]
		if (outputLimited && options.projectOutputLimit === true && Array.isArray(choices)) {
			tail[0] = encode.encode(
				`data: ${JSON.stringify(
					withFields(initial, {
						choices: (choices as ReadonlyArray<Schema.Json>).map((choice): Schema.Json =>
							isObject(choice) && choice["finish_reason"] === "length"
								? withFields(choice, { finish_reason: "stop" })
								: choice,
						),
					}),
				)}\n\n`,
			)
		}
		const ending = chatFailed
			? undefined
			: chatStopReason === "content_filter"
				? refusalEnding()
				: explicitRefusal
					? refusalEnding(chatRefusal, chatRefusalTruncated && chatRefusalHasText)
					: outputLimited
						? { type: "output_limit" as const }
						: doneFrame || chatStopReason === "stop"
							? { type: "normal" as const }
							: undefined
		await publishTerminal(controller, tail, chatCompletionCounts(usage), ending)
	}
	const observeMessageDelta = (event: Schema.JsonObject) => {
		const delta = event["usage"]
		const stop = event["delta"]
		const reason = isObject(stop) ? stop["stop_reason"] : undefined
		const hasStopReason = typeof reason === "string"
		const output = isObject(delta) ? delta["output_tokens"] : undefined
		if (hasStopReason || (sawTerminalDelta && output !== undefined)) {
			terminalOutput = tokenCount(output)
		}
		sawTerminalDelta ||= hasStopReason
		if (isObject(delta)) {
			usage = Object.fromEntries([
				...Object.entries(usage),
				...Object.entries(delta).filter(([, count]) => count !== null),
			])
		}
	}
	const finishMessagesTerminal = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		frame: Uint8Array,
		ending: MeteredReplyEnding,
	) => {
		// Native clients may stop consuming at message_delta. Settle only after message_stop.
		const tail = [frame]
		let tailBytes = frame.byteLength
		for (;;) {
			const next = await nextFrame()
			if (cancelled) {
				return
			}
			if (!options.active()) {
				throw new Error("The engine step has ended.")
			}
			if (next === undefined) {
				throw new Error("The provider ended the message without message_stop.")
			}
			tailBytes += next.bytes.byteLength
			if (tailBytes > MAX_NATIVE_REQUEST_BYTES) {
				throw new Error("The provider sent an oversized stream tail.")
			}
			tail.push(next.bytes)
			const event = eventFrom(next.frame)
			if (event === undefined) {
				continue
			}
			if (event === "done") {
				throw new Error("The provider ended the message without message_stop.")
			}
			options.event?.(event)
			if (event["type"] === "message_stop") {
				break
			}
			if (event["type"] === "message_delta") {
				const nextDelta = event["delta"]
				if (!isObject(nextDelta) || typeof nextDelta["stop_reason"] === "string") {
					throw new Error("The provider returned conflicting message stops.")
				}
				observeMessageDelta(event)
			} else if (event["type"] !== "ping") {
				throw new Error("The provider did not finish the message.")
			}
		}
		await publishTerminal(controller, tail, anthropicCounts(usage, terminalOutput), ending)
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			abort = () => {
				cancelled = true
				stop()
				void settle().catch(() => undefined)
				controller.error(options.signal.reason)
			}
			if (options.signal.aborted) {
				abort()
			} else {
				options.signal.addEventListener("abort", abort, { once: true })
			}
		},
		async pull(controller) {
			// Codex can invoke the tool and close its stream before response.completed.
			// Keep the finished call and subsequent frames private until usage is settled.
			const toolTail: Array<Uint8Array> = []
			let toolTailBytes = 0
			const holdToolFrame = (bytes: Uint8Array) => {
				toolTailBytes += bytes.byteLength
				if (toolTailBytes > MAX_NATIVE_REQUEST_BYTES) {
					throw new Error("The provider sent an oversized stream tail.")
				}
				toolTail.push(bytes)
			}
			try {
				for (;;) {
					if (!options.active()) {
						throw new Error("The engine step has ended.")
					}
					const next = await nextFrame()
					if (cancelled) {
						return
					}
					if (!options.active()) {
						throw new Error("The engine step has ended.")
					}
					const event = next === undefined ? undefined : eventFrom(next.frame)
					if (toolTail.length > 0 && (next === undefined || event === "done")) {
						throw new Error("The provider ended the tool response before its terminal event.")
					}
					if (next === undefined) {
						await settle()
						if (!cancelled) {
							stop()
							controller.close()
						}
						return
					}
					const { bytes } = next
					if (event === "done" && isChatCompletion) {
						await publishTerminal(
							controller,
							[bytes],
							undefined,
							chatFailed ? undefined : { type: "normal" },
						)
						return
					}
					if (event !== undefined && event !== "done") {
						options.event?.(event)
						const type = event["type"]
						const projected = options.projectEvent?.(event)
						const projectedEvent = projected ?? event
						const frameBytes =
							projected === undefined
								? bytes
								: namedFrame(
										typeof projected["type"] === "string" ? projected["type"] : String(type),
										projected,
									)
						providerFailed ||= type === "error"
						const part = event["message"]
						if (isChatCompletion && observeChatFrame(event)) {
							await finishChat(controller, frameBytes, projectedEvent)
							return
						}
						if (type === "message_start" && isObject(part)) {
							messageStarted = true
							usage = isObject(part["usage"]) ? part["usage"] : {}
							sawTerminalDelta = false
							terminalOutput = undefined
						}
						if (type === "message_delta") {
							observeMessageDelta(event)
							const delta = event["delta"]
							if (
								provider === "anthropic" &&
								messageStarted &&
								!providerFailed &&
								isObject(delta)
							) {
								const reason = delta["stop_reason"]
								if (reason === "refusal" || reason === "sensitive") {
									await finishMessagesTerminal(controller, frameBytes, refusalEnding())
									return
								}
								if (reason === "max_tokens" && options.projectOutputLimit === true) {
									const projectedDelta = namedFrame(
										"message_delta",
										withFields(projectedEvent, {
											delta: withFields(delta, { stop_reason: "end_turn" }),
										}),
									)
									await finishMessagesTerminal(controller, projectedDelta, { type: "output_limit" })
									return
								}
							}
						}
						const native = event["response"]
						if (isObject(native) && isObject(native["usage"])) {
							usage = native["usage"]
						}
						if (
							type === "message_stop" ||
							type === "response.completed" ||
							type === "response.incomplete" ||
							type === "response.failed"
						) {
							const openAIWebSearches =
								provider === "openai" && isObject(native) && Array.isArray(native["output"])
									? (native["output"] as ReadonlyArray<unknown>).filter(
											(entry) => isObject(entry) && entry["type"] === "web_search_call",
										).length
									: 0
							const counts =
								type === "message_stop"
									? provider === "anthropic"
										? anthropicCounts(usage, terminalOutput)
										: undefined
									: provider === "openai"
										? openAICounts(
												usage["input_tokens"],
												usage["output_tokens"],
												usage["input_tokens_details"],
												openAIWebSearches,
											)
										: undefined
							const outputLimited =
								provider === "openai" &&
								type === "response.incomplete" &&
								!providerFailed &&
								isObject(native) &&
								native["status"] === "incomplete" &&
								(native["error"] === undefined || native["error"] === null) &&
								isObject(native["incomplete_details"]) &&
								native["incomplete_details"]["reason"] === "max_output_tokens"
							const projectedNative = isObject(projectedEvent["response"])
								? projectedEvent["response"]
								: native
							const terminal =
								outputLimited && options.projectOutputLimit === true && isObject(projectedNative)
									? namedFrame(
											"response.completed",
											withFields(projectedEvent, {
												type: "response.completed",
												response: withFields(projectedNative, {
													status: "completed",
													incomplete_details: null,
												}),
											}),
										)
									: frameBytes
							const refusal =
								provider === "openai" &&
								!providerFailed &&
								isObject(native) &&
								(native["error"] === undefined || native["error"] === null)
									? responseRefusal(type, native)
									: undefined
							const ending =
								refusal ??
								(type === "response.failed"
									? undefined
									: { type: outputLimited ? "output_limit" : "normal" })
							if (toolTail.length > 0) {
								holdToolFrame(terminal)
							}
							await publishTerminal(
								controller,
								toolTail.length > 0 ? toolTail : [terminal],
								counts,
								ending,
							)
							return
						}
						const item = event["item"]
						if (
							provider === "openai" &&
							(type === "response.function_call_arguments.done" ||
								(type === "response.output_item.done" &&
									isObject(item) &&
									item["type"] === "function_call"))
						) {
							holdToolFrame(frameBytes)
							continue
						}
						if (toolTail.length > 0) {
							holdToolFrame(frameBytes)
							continue
						}
						controller.enqueue(frameBytes)
						return
					}
					if (toolTail.length > 0) {
						holdToolFrame(bytes)
						continue
					}
					controller.enqueue(bytes)
					return
				}
			} catch (error) {
				cancelUpstream()
				await settle().catch(() => undefined)
				if (!cancelled) {
					stop()
					controller.error(error)
				}
			}
		},
		async cancel() {
			cancelled = true
			stop()
			await settle().catch(() => undefined)
		},
	})
}
