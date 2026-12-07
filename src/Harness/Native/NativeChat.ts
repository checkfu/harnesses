import type { AgentEffort } from "../../Protocol/ModelEffort.ts"
import type { ProviderTransport } from "../ProviderTransport.ts"
import * as Schema from "effect/Schema"
import { chatGatewayEffortFormat } from "../Capabilities.ts"
import { meteredModelStream } from "../ProviderModelUsage.ts"
import { readNativeBody } from "./NativeBody.ts"
import { makeNativeDispatch } from "./NativeModel.ts"
import type { NativeModelScope } from "./NativeModel.ts"

export interface NativeChatBinding extends ProviderTransport {
	readonly format: "chat-completions"
	readonly provider: string
}

const isObject = Schema.is(Schema.JsonObject)
const isArray = Schema.is(Schema.Array(Schema.Json))
const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			model: Schema.String,
			messages: Schema.Array(Schema.JsonObject),
			tools: Schema.optionalKey(Schema.Array(Schema.JsonObject)),
			max_completion_tokens: Schema.optionalKey(
				Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 131_072 })),
			),
			stream: Schema.Literal(true),
		}),
	),
)

const validateChatTool = (
	names: ReadonlySet<string>,
	event: Schema.JsonObject,
	current: string,
): string => {
	const choices = event["choices"]
	if (!isArray(choices)) {
		return current
	}
	if (choices.length > 1) {
		throw new Error("The Chat Completions route returned multiple choices.")
	}
	const [choice] = choices
	if (!isObject(choice)) {
		return current
	}
	const delta = choice["delta"]
	const calls = isObject(delta) ? delta["tool_calls"] : undefined
	if (isArray(calls) && calls.length > 0) {
		if (calls.length !== 1) {
			throw new Error("The Chat Completions route returned parallel tool calls.")
		}
		const [call] = calls
		if (!isObject(call) || call["index"] !== 0) {
			throw new Error("The Chat Completions route returned an invalid tool call.")
		}
		const fn = call["function"]
		if (fn !== undefined && fn !== null && !isObject(fn)) {
			throw new Error("The Chat Completions route returned an invalid tool call.")
		}
		const name = fn?.["name"]
		if (typeof name === "string") {
			current += name
			if (![...names].some((allowed) => allowed.startsWith(current))) {
				throw new Error("The Chat Completions route returned an unavailable tool.")
			}
		}
	}
	if (choice["finish_reason"] === "tool_calls" && !names.has(current)) {
		throw new Error("The Chat Completions route returned an unavailable tool.")
	}
	return current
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

const chatReasoning = (binding: NativeChatBinding, effort: AgentEffort | undefined) => {
	if (effort === undefined) return {}
	const format = chatGatewayEffortFormat(binding.provider, binding.endpoint.origin)
	if (format === "reasoning") {
		return { reasoning: { effort } }
	}
	if (format === "reasoning_effort") {
		return { reasoning_effort: effort === "xhigh" || effort === "max" ? "high" : effort }
	}
	return {}
}

const hasAdmittedImages = (
	messages: ReadonlyArray<Schema.JsonObject>,
	prompt: string,
	count: number,
) => {
	let attached = false
	for (const message of messages) {
		const content = message["content"]
		if (!isArray(content)) continue
		const parts = content.filter(isObject)
		const images = parts.filter((part) => part["type"] === "image_url")
		if (images.length === 0) continue
		if (attached || message["role"] !== "user" || images.length !== count) return false
		if (!parts.some((part) => part["type"] === "text" &&
			typeof part["text"] === "string" && part["text"].split("\n").includes(prompt))) return false
		if (images.some((image) => {
			const value = image["image_url"]
			return !isObject(value) || typeof value["url"] !== "string" || !value["url"].startsWith("data:image/")
		})) return false
		// The runner may normalize admitted images before forwarding them.
		attached = true
	}
	return attached
}

export const makeNativeChat = (
	binding: NativeChatBinding,
	scope: NativeModelScope,
	grokBuild: boolean,
	effort?: AgentEffort,
	images?: {
		readonly count: number
		readonly prompt: string
		readonly rejected: () => boolean
		readonly reject: () => void
	},
) => {
	const dispatch = makeNativeDispatch(binding.provider, {
		...scope,
		active: () => scope.active() && images?.rejected() !== true,
	})
	return async (request: Request): Promise<Response> => {
		const signal = AbortSignal.any([request.signal, scope.signal])
		const raw = await readNativeBody(request, signal)
		if (raw === null) {
			return new Response(null, { status: 413 })
		}
		if (images?.rejected() === true) return new Response(null, { status: 422 })
		const { model, messages, tools, max_completion_tokens } = decode(raw)
		if (model !== scope.model) {
			return new Response(null, { status: 403 })
		}
		const utility = tools?.length === 1 ? tools[0]?.["function"] : undefined
		if (grokBuild && isObject(utility) && utility["name"] === "session_title") {
			// Grok titles its transient conversation independently of the user turn.
			return scope.active() && !signal.aborted
				? sessionTitleReply(model)
				: new Response(null, { status: 403 })
		}
		// A runner can reject an attachment locally and still ask the model to answer.
		if (images !== undefined && !hasAdmittedImages(messages, images.prompt, images.count)) {
			if (!scope.active() || signal.aborted) return new Response(null, { status: 403 })
			images.reject()
			return new Response(null, { status: 422 })
		}
		const allowedTools = tools?.filter((tool) => {
			const fn = tool["function"]
			return (
				tool["type"] === "function" &&
				isObject(fn) &&
				typeof fn["name"] === "string" &&
				scope.names.has(fn["name"]) &&
				isObject(fn["parameters"])
			)
		})
		const payload = {
			model,
			messages: withToolContent(messages, scope.toolContent),
			stream: true,
			stream_options: { include_usage: true },
			...chatReasoning(binding, effort),
			...(max_completion_tokens === undefined ? {} : { max_completion_tokens }),
			...(allowedTools === undefined || allowedTools.length === 0
				? {}
				: { tools: allowedTools, parallel_tool_calls: false }),
		}
		const headers = new Headers(binding.headers)
		headers.set("content-type", "application/json")
		headers.set("accept", "text/event-stream")
		return dispatch({
			signal,
			fetchUpstream: () =>
				(binding.fetch ?? fetch)(binding.endpoint, {
					method: "POST",
					body: JSON.stringify(payload),
					headers,
					signal,
					redirect: "manual",
				}),
			stream: (body, settle) => {
				const finishResponse = scope.startResponse?.()
				let toolName = ""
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
							toolName = validateChatTool(scope.names, event, toolName)
							const choices = event["choices"]
							const first: unknown = Array.isArray(choices) ? choices[0] : undefined
							const delta = isObject(first) ? first["delta"] : undefined
							if (isObject(delta) && typeof delta["content"] === "string") {
								preview?.text(0, delta["content"])
							}
						},
						complete: (ending) => {
							finishResponse?.(ending)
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
