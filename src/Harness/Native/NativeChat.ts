import type { AgentEffort } from "../../Protocol/ModelEffort.ts"
import { MAX_MODEL_OUTPUT_TOKENS } from "../../Protocol/Limits.ts"
import type { VendorHarness } from "../../Protocol/Native.ts"
import {
	ANTIGRAVITY_NATIVE_TOOL_NAMES,
	GROK_NATIVE_TOOL_NAMES,
} from "../../Protocol/NativeToolAllowlists.ts"
import type { ProviderTransport } from "../ProviderTransport.ts"
import * as Schema from "effect/Schema"
import { chatGatewayEffortFormat, chatGatewayOutputLimitField } from "../Capabilities.ts"
import { meteredModelStream } from "../ProviderModelUsage.ts"
import { readNativeBody } from "./NativeBody.ts"
import { rejectMissingNativeImages } from "./NativeImages.ts"
import { makeNativeDispatch, modelRequestDigest } from "./NativeModel.ts"
import type { NativeModelScope } from "./NativeModel.ts"
import { NATIVE_HARNESS_SPECS, resolveNativeChatHarness } from "./NativeSpecs.ts"
import type { NativeChatAllowlist } from "./NativeSpecs.ts"
import { logWarning } from "../../Log.ts"

export interface NativeChatBinding extends ProviderTransport {
	readonly format: "chat-completions"
	readonly provider: string
}

const isObject = Schema.is(Schema.JsonObject)
const isArray = Schema.is(Schema.Array(Schema.Json))
const outputTokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const isOutputTokenLimit = Schema.is(outputTokens)
const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			model: Schema.String,
			messages: Schema.Array(Schema.JsonObject),
			tools: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
			max_completion_tokens: Schema.optionalKey(outputTokens),
			max_tokens: Schema.optionalKey(Schema.Unknown),
			stream: Schema.Literal(true),
		}),
	),
)

export { ANTIGRAVITY_NATIVE_TOOL_NAMES, GROK_NATIVE_TOOL_NAMES }

const isAllowedNativeChatTool = (
	name: string,
	scope: Pick<
		NativeModelScope,
		"names" | "allowNativeTools" | "allowWebSearch" | "disabledNativeTools"
	>,
	allowlist: NativeChatAllowlist,
): boolean => {
	if (scope.names.has(name)) {
		return true
	}
	if (scope.allowNativeTools !== true) {
		return false
	}
	if (scope.disabledNativeTools?.has(name) === true) {
		return false
	}
	if (allowlist.nativeTools.has(name)) {
		return true
	}
	return scope.allowWebSearch === true && allowlist.webSearchTools.has(name)
}

const validateChatTool = (
	names: ReadonlySet<string>,
	event: Schema.JsonObject,
	current: Map<number, string>,
	allowParallel: boolean,
): void => {
	const choices = event["choices"]
	if (!isArray(choices)) {
		return
	}
	if (choices.length > 1) {
		throw new Error("The Chat Completions route returned multiple choices.")
	}
	const [choice] = choices
	if (!isObject(choice)) {
		return
	}
	const delta = choice["delta"]
	const calls = isObject(delta) ? delta["tool_calls"] : undefined
	if (isArray(calls) && calls.length > 0) {
		if (!allowParallel && calls.length !== 1) {
			throw new Error("The Chat Completions route returned parallel tool calls.")
		}
		for (const call of calls) {
			if (
				!isObject(call) ||
				typeof call["index"] !== "number" ||
				!Number.isInteger(call["index"])
			) {
				throw new Error("The Chat Completions route returned an invalid tool call.")
			}
			const index = call["index"]
			if (
				index < 0 ||
				(!allowParallel && index !== 0) ||
				(allowParallel && !current.has(index) && index !== current.size)
			) {
				throw new Error("The Chat Completions route returned an invalid tool call.")
			}
			const fn = call["function"]
			if (fn !== undefined && fn !== null && !isObject(fn)) {
				throw new Error("The Chat Completions route returned an invalid tool call.")
			}
			const name = fn?.["name"]
			if (typeof name === "string") {
				const next = (current.get(index) ?? "") + name
				current.set(index, next)
				if (![...names].some((allowed) => allowed.startsWith(next))) {
					throw new Error("The Chat Completions route returned an unavailable tool.")
				}
			}
		}
	}
	if (choice["finish_reason"] === "tool_calls") {
		if (current.size === 0) {
			throw new Error("The Chat Completions route returned an unavailable tool.")
		}
		for (const name of current.values()) {
			if (!names.has(name)) {
				throw new Error("The Chat Completions route returned an unavailable tool.")
			}
		}
	}
}

const sessionTitleReply = (model: string) => {
	const frame = (delta: Schema.JsonObject, finish_reason: "stop" | null) =>
		`data: ${JSON.stringify({
			id: "checkfu-internal-title",
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model,
			choices: [{ index: 0, delta, finish_reason }],
		})}\n\n`
	return new Response(
		frame({ role: "assistant", content: "Checkfu Session" }, null) +
			frame({}, "stop") +
			"data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	)
}

const withToolContent = (
	messages: ReadonlyArray<Schema.JsonObject>,
	results: NativeModelScope["toolContent"],
): ReadonlyArray<Schema.JsonObject> => {
	if (results === undefined || results.size === 0) {
		return messages
	}
	const content = Array.from(results, ([id, result]) => [
		{ type: "text", text: `Results from completed Checkfu tool call ${id}.` },
		...result.content.map((part) =>
			part.type === "text"
				? part
				: { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } },
		),
	]).flat()
	// Chat Completions accepts images in user content. Keep its captions in the same attachment.
	return [...messages, { role: "user", content }]
}

const chatReasoningDelta = (delta: Schema.JsonObject): string | undefined => {
	const reasoning = delta["reasoning"]
	if (typeof reasoning === "string" && reasoning !== "") {
		return reasoning
	}
	const alias = delta["reasoning_content"]
	if (typeof alias === "string" && alias !== "") {
		return alias
	}
	const details = delta["reasoning_details"]
	if (!isArray(details)) {
		return undefined
	}
	let text = ""
	for (const detail of details) {
		if (!isObject(detail) || detail["type"] === "reasoning.encrypted") {
			continue
		}
		const part =
			typeof detail["text"] === "string" && detail["text"] !== ""
				? detail["text"]
				: typeof detail["summary"] === "string" && detail["summary"] !== ""
					? detail["summary"]
					: undefined
		if (part !== undefined) {
			text += part
		}
	}
	return text === "" ? undefined : text
}

const chatReasoning = (binding: NativeChatBinding, effort: AgentEffort | undefined) => {
	if (effort === undefined) {
		return {}
	}
	const format = chatGatewayEffortFormat(binding.provider, binding.endpoint.origin)
	if (format === "reasoning") {
		return { reasoning: { effort } }
	}
	if (format === "reasoning_effort") {
		return { reasoning_effort: effort === "xhigh" || effort === "max" ? "high" : effort }
	}
	logWarning(
		`Reasoning effort "${effort}" is not supported on chat gateway ${binding.provider} (${binding.endpoint.origin}); omitting effort from request.`,
	)
	return {}
}

export const makeNativeChat = (
	binding: NativeChatBinding,
	scope: NativeModelScope,
	harness: boolean | VendorHarness | undefined,
	effort?: AgentEffort,
) => {
	const chatHarness = resolveNativeChatHarness(harness)
	const allowlist =
		chatHarness === undefined ? undefined : NATIVE_HARNESS_SPECS[chatHarness].chatAllowlist
	const dispatch = makeNativeDispatch(binding.provider, scope)
	return async (request: Request): Promise<Response> => {
		const signal = AbortSignal.any([request.signal, scope.signal])
		const raw = await readNativeBody(request, signal)
		if (raw === null) {
			return new Response(null, { status: 413 })
		}
		if (scope.inputImages?.rejected() === true) {
			return new Response(null, { status: 422 })
		}
		const { model, messages, tools, max_completion_tokens, max_tokens } = decode(raw)
		if (model !== scope.model) {
			return new Response(null, { status: 403 })
		}
		const utility = tools?.length === 1 ? tools[0]?.["function"] : undefined
		if (
			allowlist?.synthesizesSessionTitle === true &&
			isObject(utility) &&
			utility["name"] === "session_title"
		) {
			// Grok titles its transient conversation independently of the user turn.
			return scope.active() && !signal.aborted
				? sessionTitleReply(model)
				: new Response(null, { status: 403 })
		}
		const rejectedImage = rejectMissingNativeImages(
			scope.inputImages,
			messages,
			"chat",
			scope.active,
			signal,
		)
		if (rejectedImage !== undefined) {
			return rejectedImage
		}
		const names = new Set<string>()
		const allowedTools = tools?.filter((tool) => {
			const fn = tool["function"]
			if (
				tool["type"] !== "function" ||
				!isObject(fn) ||
				typeof fn["name"] !== "string" ||
				!(allowlist !== undefined
					? isAllowedNativeChatTool(fn["name"], scope, allowlist)
					: scope.names.has(fn["name"])) ||
				!isObject(fn["parameters"])
			) {
				return false
			}
			names.add(fn["name"])
			return true
		})
		const allowParallel = scope.allowParallelTools ?? scope.allowNativeTools === true
		const legacyLimit = isOutputTokenLimit(max_tokens) ? max_tokens : undefined
		const outputField =
			max_completion_tokens !== undefined
				? "max_completion_tokens"
				: legacyLimit !== undefined
					? "max_tokens"
					: chatGatewayOutputLimitField(binding.provider, binding.endpoint.origin)
		const maxOutputTokens = Math.min(
			scope.outputTokenLimit ?? MAX_MODEL_OUTPUT_TOKENS,
			MAX_MODEL_OUTPUT_TOKENS,
		)
		const tokenLimit = max_completion_tokens ?? legacyLimit ?? scope.outputTokenLimit
		const payload = {
			model,
			messages: withToolContent(messages, scope.toolContent),
			stream: true,
			stream_options: { include_usage: true },
			...chatReasoning(binding, effort),
			...(tokenLimit === undefined ? {} : { [outputField]: Math.min(tokenLimit, maxOutputTokens) }),
			...(allowedTools === undefined || allowedTools.length === 0
				? {}
				: allowParallel
					? { tools: allowedTools }
					: { tools: allowedTools, parallel_tool_calls: false }),
		}
		const headers = new Headers(binding.headers)
		headers.set("content-type", "application/json")
		headers.set("accept", "text/event-stream")
		const bodyJson = JSON.stringify(payload)
		const requestDigest = await modelRequestDigest(bodyJson)
		return dispatch({
			signal,
			requestDigest,
			fetchUpstream: () =>
				(binding.fetch ?? fetch)(binding.endpoint, {
					method: "POST",
					body: bodyJson,
					headers,
					signal,
					redirect: "manual",
				}),
			stream: (body, settle) => {
				const response = scope.startResponse?.()
				const toolNames = new Map<number, string>()
				let reportedCost: number | undefined
				const preview = scope.startPreview?.()
				return meteredModelStream(
					body,
					"openai-completions",
					{
						active: () => scope.active() && !signal.aborted,
						signal,
						projectOutputLimit: true,
						event: (event) => {
							const usage = event["usage"]
							if (
								binding.provider === "openrouter" &&
								isObject(usage) &&
								typeof usage["cost"] === "number"
							) {
								reportedCost = usage["cost"]
							}
							validateChatTool(names, event, toolNames, allowParallel)
							const choices = event["choices"]
							const first: unknown = Array.isArray(choices) ? choices[0] : undefined
							const delta = isObject(first) ? first["delta"] : undefined
							if (isObject(delta)) {
								if (typeof delta["content"] === "string") {
									preview?.text(0, delta["content"])
								}
								const reasoning = chatReasoningDelta(delta)
								if (reasoning !== undefined) {
									preview?.thinking()
									response?.reasoning(reasoning)
								}
							}
						},
						complete: async (ending) => {
							await response?.complete(ending)
							if (ending.type !== "refusal") {
								preview?.complete()
							}
						},
					},
					(counts) => settle(counts, reportedCost),
				)
			},
		})
	}
}
