import type { AgentEffort } from "../../Protocol/ModelEffort.ts"
import type { ProviderTransport } from "../ProviderTransport.ts"
import * as Schema from "effect/Schema"
import { chatGatewayEffortFormat } from "../Capabilities.ts"
import { meteredModelStream } from "../ProviderModelUsage.ts"
import { readNativeBody } from "./NativeBody.ts"
import { rejectMissingNativeImages } from "./NativeImages.ts"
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

export const GROK_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"Read",
	"ReadFile",
	"ViewFile",
	"ViewImage",
	"Write",
	"WriteFile",
	"CreateFile",
	"Edit",
	"EditFile",
	"MultiEdit",
	"StrReplace",
	"Delete",
	"DeleteFile",
	"ApplyPatch",
	"NotebookEdit",
	"Bash",
	"Shell",
	"RunCommand",
	"ExecuteShell",
	"Grep",
	"GrepSearch",
	"Glob",
	"GlobSearch",
	"LS",
	"ListDir",
	"ListDirectory",
	"FindFiles",
	"SearchFiles",
	"TodoWrite",
	"TodoRead",
	"UpdatePlan",
	"Skill",
	"WebFetch",
	"GetMcpTools",
	"CallMcpTool",
	"view_file",
	"view_image",
	"read_file",
	"write_file",
	"create_file",
	"edit_file",
	"str_replace",
	"delete_file",
	"apply_patch",
	"bash",
	"shell",
	"run_command",
	"grep",
	"glob",
	"list_dir",
	"search_files",
	"find_files",
	"web_fetch",
	"todo_write",
	"skill",
])

const GROK_WEB_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
	"WebSearch",
	"SearchWeb",
	"XSearch",
	"web_search",
	"search_web",
	"x_search",
])

export const ANTIGRAVITY_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"view_file",
	"view_file_outline",
	"view_code_item",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
	"delete_file",
	"list_dir",
	"find_by_name",
	"grep_search",
	"run_command",
	"command_status",
	"send_command_input",
	"read_terminal",
	"read_file",
	"write_file",
	"edit_file",
	"apply_patch",
	"bash",
	"shell",
	"glob",
	"grep",
	"read_url_content",
	"view_content_chunk",
	"call_mcp_tool",
	"list_resources",
	"read_resource",
	"task_boundary",
	"notify_user",
	"generate_image",
	"read_skill",
	"list_skills",
])

const ANTIGRAVITY_WEB_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
	"search_web",
	"web_search",
	"WebSearch",
])

const isAllowedGrokChatTool = (
	name: string,
	scope: Pick<NativeModelScope, "names" | "allowNativeTools" | "allowWebSearch">,
): boolean => {
	if (scope.names.has(name)) return true
	if (scope.allowNativeTools !== true) return false
	if (name.startsWith("checkfu__")) return true
	if (GROK_NATIVE_TOOL_NAMES.has(name)) return true
	return scope.allowWebSearch === true && GROK_WEB_SEARCH_TOOL_NAMES.has(name)
}

const isAllowedAntigravityChatTool = (
	name: string,
	scope: Pick<NativeModelScope, "names" | "allowNativeTools" | "allowWebSearch">,
): boolean => {
	if (scope.names.has(name)) return true
	if (scope.allowNativeTools !== true) return false
	if (name.startsWith("mcp_checkfu_") || name.startsWith("mcp__checkfu__")) return true
	if (ANTIGRAVITY_NATIVE_TOOL_NAMES.has(name)) return true
	return scope.allowWebSearch === true && ANTIGRAVITY_WEB_SEARCH_TOOL_NAMES.has(name)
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
			if (!allowParallel && index !== 0) {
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

const chatReasoning = (binding: NativeChatBinding, effort: AgentEffort | undefined) => {
	if (effort === undefined) return {}
	const format = chatGatewayEffortFormat(binding.provider, binding.endpoint.origin)
	if (format === "reasoning") {
		return { reasoning: { effort } }
	}
	if (format === "reasoning_effort") {
		return { reasoning_effort: effort === "xhigh" || effort === "max" ? "high" : effort }
	}
	console.warn(
		`Reasoning effort "${effort}" is not supported on chat gateway ${binding.provider} (${binding.endpoint.origin}); omitting effort from request.`,
	)
	return {}
}

export const makeNativeChat = (
	binding: NativeChatBinding,
	scope: NativeModelScope,
	harness: boolean | "grok-build" | "antigravity",
	effort?: AgentEffort,
) => {
	const grokBuild = harness === true || harness === "grok-build"
	const antigravity = harness === "antigravity"
	const dispatch = makeNativeDispatch(binding.provider, scope)
	return async (request: Request): Promise<Response> => {
		const signal = AbortSignal.any([request.signal, scope.signal])
		const raw = await readNativeBody(request, signal)
		if (raw === null) {
			return new Response(null, { status: 413 })
		}
		if (scope.inputImages?.rejected() === true) return new Response(null, { status: 422 })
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
		const rejectedImage = rejectMissingNativeImages(
			scope.inputImages,
			messages,
			"chat",
			scope.active,
			signal,
		)
		if (rejectedImage !== undefined) return rejectedImage
		const names = new Set<string>()
		const allowedTools = tools?.filter((tool) => {
			const fn = tool["function"]
			if (
				tool["type"] !== "function" ||
				!isObject(fn) ||
				typeof fn["name"] !== "string" ||
				!(grokBuild
					? isAllowedGrokChatTool(fn["name"], scope)
					: antigravity
						? isAllowedAntigravityChatTool(fn["name"], scope)
						: scope.names.has(fn["name"])) ||
				!isObject(fn["parameters"])
			)
				return false
			names.add(fn["name"])
			return true
		})
		const allowParallel = scope.allowNativeTools === true
		const payload = {
			model,
			messages: withToolContent(messages, scope.toolContent),
			stream: true,
			stream_options: { include_usage: true },
			...chatReasoning(binding, effort),
			...(max_completion_tokens === undefined ? {} : { max_completion_tokens }),
			...(allowedTools === undefined || allowedTools.length === 0
				? {}
				: allowParallel
					? { tools: allowedTools }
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
								if (typeof delta["content"] === "string") preview?.text(0, delta["content"])
								const reasoning = delta["reasoning"]
								const alias = delta["reasoning_content"]
								if (typeof reasoning === "string" && reasoning !== "")
									response?.reasoning(reasoning)
								else if (typeof alias === "string") response?.reasoning(alias)
							}
						},
						complete: (ending) => {
							response?.complete(ending)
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
