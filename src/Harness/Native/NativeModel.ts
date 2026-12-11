import type { ProviderTransport } from "../ProviderTransport.ts"
import { MAX_MODEL_OUTPUT_TOKENS } from "../../Protocol/Limits.ts"
import { emptyTokenCounts } from "../../Protocol/Usage.ts"
import type { NativeStepRequest } from "../../Protocol/Native.ts"
import {
	CLAUDE_NATIVE_TOOL_NAMES,
	CODEX_NATIVE_TOOL_NAMES,
} from "../../Protocol/NativeToolAllowlists.ts"
import type { ModelPricingSnapshot } from "../../Protocol/Pricing.ts"
import {
	meteredModelStream,
	modelRequestCost,
	modelSpendRefusalResponse,
	rejectedCredentialResponse,
} from "../ProviderModelUsage.ts"
import type {
	MeteredProvider,
	MeteredReplyEnding,
	ProviderTokenCounts,
} from "../ProviderModelUsage.ts"
import { readNativeBody } from "./NativeBody.ts"
import { rejectMissingNativeImages } from "./NativeImages.ts"
import type { NativeInputImageGuard } from "./NativeImages.ts"
import * as Schema from "effect/Schema"
import { isModelSpendRefused } from "../../Pi/ModelUsageCalls.ts"
import type { ModelUsageRecorder, SettleUsageInput } from "../../Pi/ModelUsageCalls.ts"
import { providerReportedCost } from "../../Pi/PiRequestPricing.ts"
import type { RuntimeResponsePreview } from "../TurnPreviews.ts"
import type { WorkspaceToolResult } from "../../Workspace/Tools.ts"

const isObject = Schema.is(Schema.JsonObject)
const jsonFields = (value: Schema.JsonObject): Readonly<Record<string, Schema.Json>> => value
const isJsonArray = Schema.is(Schema.Array(Schema.Json))
const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

export interface NativeModelBinding extends ProviderTransport {
	readonly format: "openai-responses" | "anthropic-messages"
	readonly provider: string
}

interface NativeRecoveredToolResult {
	readonly id: string
	readonly name: string
	readonly arguments: Schema.JsonObject
	readonly text: string
	readonly isError: boolean
}

export interface NativeModelScope {
	readonly session: string
	readonly turn: number
	readonly model: string
	readonly pricing: ModelPricingSnapshot
	readonly outputTokenLimit?: number | undefined
	readonly history: NativeStepRequest["history"]
	readonly toolHistory?: NativeStepRequest["toolHistory"]
	readonly toolContent?: ReadonlyMap<string, WorkspaceToolResult> | undefined
	readonly latestToolResultId?: string | (() => string | undefined) | undefined
	readonly inStepToolResultIds?: (() => ReadonlySet<string>) | undefined
	readonly stepResults?: ReadonlyArray<NativeRecoveredToolResult> | undefined
	readonly names: ReadonlySet<string>
	/** Explicitly allows parallel tool calls on the wire even when native built-in tools are off. */
	readonly allowParallelTools?: boolean
	/** Explicitly allows vetted native built-in tools and parallel tool calls (G2 harnesses). */
	readonly allowNativeTools?: boolean
	/** Explicitly allows provider-side web search tools under unrestricted networking (C15 + C11). */
	readonly allowWebSearch?: boolean
	/** Native tool names disabled by the agent's built-in tool policy. */
	readonly disabledNativeTools?: ReadonlySet<string>
	/** Deduplicate history entries already contained in a resumed Claude Code native transcript. */
	readonly deduplicateResumedHistory?: boolean
	readonly inputImages?: NativeInputImageGuard
	readonly active: () => boolean
	readonly signal: AbortSignal
	readonly record: ModelUsageRecorder
	readonly checkpoint: (receipt: SettleUsageInput) => Promise<void>
	readonly isModelDispatchBlocked?: (digest: string | undefined) => boolean
	readonly beforeModelDispatch?: (digest: string | undefined) => Promise<void>
	readonly onDispatch?: (toolResultId: string | undefined) => void
	readonly onDispatchIds?: (toolResultIds: ReadonlyArray<string>) => void
	readonly observed: (usage: Pick<SettleUsageInput, "input_tokens" | "output_tokens">) => void
	readonly rejectedCredential?: () => void
	readonly startResponse?: () => {
		readonly reasoning: (text: string) => void
		readonly complete: (ending: MeteredReplyEnding) => void | Promise<void>
	}
	readonly startPreview?: () =>
		| (RuntimeResponsePreview & { readonly complete: () => void })
		| undefined
}

export { CLAUDE_NATIVE_TOOL_NAMES, CODEX_NATIVE_TOOL_NAMES }

const CODEX_CHECKFU_NAMESPACE = "mcp__checkfu"

const CODEX_NATIVE_TOOL_TYPES: ReadonlySet<string> = new Set([
	"local_shell",
	"apply_patch",
	"custom",
])

const WEB_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set(["WebSearch", "web_search"])

const allowedTool = (value: unknown, names: ReadonlySet<string>): value is Schema.JsonObject =>
	isObject(value) && typeof value["name"] === "string" && names.has(value["name"])

const isAllowedWebSearchTool = (tool: unknown, provider: MeteredProvider): boolean => {
	if (!isObject(tool)) {
		return false
	}
	const type = tool["type"]
	if (provider === "anthropic") {
		return (
			(typeof type === "string" && type.startsWith("web_search_")) ||
			(allowedTool(tool, WEB_SEARCH_TOOL_NAMES) && (type === undefined || type === "custom"))
		)
	}
	return type === "web_search" || type === "web_search_preview"
}

const openAIFields = [
	"model",
	"input",
	"instructions",
	"stream",
	"reasoning",
	"max_output_tokens",
	"temperature",
	"top_p",
	"text",
	"truncation",
	"include",
	"prompt_cache_key",
]
const anthropicFields = [
	"model",
	"messages",
	"system",
	"stream",
	"max_tokens",
	"thinking",
	"output_config",
	"context_management",
	"cache_control",
	"temperature",
	"top_p",
	"top_k",
]

const openAIInputForProvider = (
	input: Schema.Json | undefined,
	results: NativeModelScope["toolContent"],
	names: ReadonlySet<string>,
) => {
	if (!isJsonArray(input)) {
		return input
	}
	return input.map((item: Schema.Json): Schema.Json => {
		if (!isObject(item)) {
			return item
		}
		if (
			item["type"] === "function_call" &&
			item["namespace"] === CODEX_CHECKFU_NAMESPACE &&
			typeof item["name"] === "string" &&
			names.has(item["name"])
		) {
			const { namespace: _omitted, ...stripped } = jsonFields(item)
			return stripped
		}
		if (
			results === undefined ||
			results.size === 0 ||
			item["type"] !== "function_call_output" ||
			typeof item["call_id"] !== "string" ||
			typeof item["output"] !== "string"
		) {
			return item
		}
		const returned = results.get(item["call_id"])
		return returned === undefined
			? item
			: {
					type: "function_call_output",
					call_id: item["call_id"],
					...(typeof item["id"] === "string" ? { id: item["id"] } : {}),
					...(typeof item["status"] === "string" ? { status: item["status"] } : {}),
					output: [
						...(returned.isError ? [{ type: "input_text", text: "Tool error:" }] : []),
						...returned.content.map((part) =>
							part.type === "text"
								? { type: "input_text", text: part.text }
								: { type: "input_image", image_url: `data:${part.mimeType};base64,${part.data}` },
						),
					],
				}
	})
}

const anthropicMessagesWithRecoveredResults = (
	messages: ReadonlyArray<Schema.JsonObject>,
	{ stepResults, toolContent }: NativeModelScope,
): ReadonlyArray<Schema.JsonObject> => {
	if (stepResults === undefined || stepResults.length === 0 || messages.length === 0) {
		return messages
	}
	const presentIds = new Set<string>()
	for (const message of messages) {
		const content = message["content"]
		if (!isJsonArray(content)) {
			continue
		}
		for (const block of content) {
			if (
				isObject(block) &&
				block["type"] === "tool_result" &&
				typeof block["tool_use_id"] === "string"
			) {
				presentIds.add(block["tool_use_id"])
			}
		}
	}
	const missing = stepResults.filter((result) => !presentIds.has(result.id))
	if (missing.length === 0) {
		return messages
	}
	const toolUseBlocks: Array<Schema.JsonObject> = []
	const toolResultBlocks: Array<Schema.JsonObject> = []
	for (const result of missing) {
		const rich = toolContent?.get(result.id)
		const content: Schema.Json =
			rich === undefined
				? result.text
				: rich.content.map((part) =>
						part.type === "text"
							? part
							: {
									type: "image",
									source: { type: "base64", media_type: part.mimeType, data: part.data },
								},
					)
		toolUseBlocks.push({
			type: "tool_use",
			id: result.id,
			name: result.name,
			input: result.arguments,
		})
		toolResultBlocks.push({
			type: "tool_result",
			tool_use_id: result.id,
			content,
			...(result.isError ? { is_error: true } : {}),
		})
	}
	const recovered: ReadonlyArray<Schema.JsonObject> = [
		{ role: "assistant", content: toolUseBlocks },
		{ role: "user", content: toolResultBlocks },
	]
	const [first, ...rest] = messages
	return first === undefined ? messages : [first, ...recovered, ...rest]
}

const resolveCurrentToolResultIds = ({
	inStepToolResultIds,
	latestToolResultId,
}: Pick<NativeModelScope, "inStepToolResultIds" | "latestToolResultId">):
	| ReadonlySet<string>
	| undefined => {
	if (inStepToolResultIds !== undefined) {
		return inStepToolResultIds()
	}
	const latestId =
		typeof latestToolResultId === "function" ? latestToolResultId() : latestToolResultId
	return latestId === undefined ? undefined : new Set([latestId])
}

const anthropicMessagesWithToolImages = (
	messages: ReadonlyArray<Schema.JsonObject>,
	scope: NativeModelScope,
): ReadonlyArray<Schema.JsonObject> => {
	const { toolContent } = scope
	const currentIds = resolveCurrentToolResultIds(scope)
	if (
		toolContent === undefined ||
		toolContent.size === 0 ||
		currentIds === undefined ||
		currentIds.size === 0
	) {
		return messages
	}
	const restored = new Set<string>()
	return messages.map((message, index) => {
		const prior = messages[index - 1]
		const calls = prior?.["content"]
		const content = message["content"]
		if (
			message["role"] !== "user" ||
			prior?.["role"] !== "assistant" ||
			!isJsonArray(calls) ||
			!isJsonArray(content)
		) {
			return message
		}
		const isLatestMessage = index === messages.length - 1
		const parts = content.map((block): Schema.Json => {
			const item: unknown = block
			if (
				!isObject(item) ||
				item["type"] !== "tool_result" ||
				typeof item["tool_use_id"] !== "string"
			) {
				return block
			}
			const id = item["tool_use_id"]
			const result = toolContent.get(id)
			if (
				isLatestMessage !== currentIds.has(id) ||
				result?.isError !== true ||
				restored.has(id) ||
				!result.content.some(({ type }) => type === "image") ||
				!calls.some((call) => isObject(call) && call["type"] === "tool_use" && call["id"] === id)
			) {
				return block
			}
			restored.add(id)
			// Claude Code retains only text for failed MCP results. Keep the admitted
			// images inside the matched tool result when replaying the native transcript.
			return {
				...item,
				is_error: true,
				content: result.content.map((part) =>
					part.type === "text"
						? part
						: {
								type: "image",
								source: { type: "base64", media_type: part.mimeType, data: part.data },
							},
				),
			}
		})
		const fields: Readonly<Record<string, Schema.Json>> = message
		return { ...fields, content: parts }
	})
}

const providerBody = (
	body: Schema.JsonObject,
	scope: NativeModelScope,
	provider: MeteredProvider,
) => {
	if (body["model"] !== scope.model || body["stream"] !== true) {
		return undefined
	}
	const allowParallel = scope.allowParallelTools ?? scope.allowNativeTools === true
	const fields = provider === "openai" ? openAIFields : anthropicFields
	const payload = Object.fromEntries(Object.entries(body).filter(([name]) => fields.includes(name)))
	const limit =
		scope.outputTokenLimit === undefined
			? undefined
			: Math.min(scope.outputTokenLimit, MAX_MODEL_OUTPUT_TOKENS)
	if (limit !== undefined) {
		const field = provider === "openai" ? "max_output_tokens" : "max_tokens"
		const requested = payload[field]
		if (typeof requested === "number" && Number.isInteger(requested) && requested > limit) {
			payload[field] = limit
		} else if (requested === undefined) {
			payload[field] = limit
		}
	}
	let codexCheckfuNamespace = false
	const tools: Array<Schema.Json> = []
	if (Schema.is(Schema.Array(Schema.Json))(body["tools"])) {
		for (const tool of body["tools"]) {
			if (scope.allowWebSearch === true && isAllowedWebSearchTool(tool, provider)) {
				tools.push(tool)
				continue
			}
			if (provider === "openai") {
				if (
					isObject(tool) &&
					tool["type"] === "namespace" &&
					tool["name"] === CODEX_CHECKFU_NAMESPACE &&
					isJsonArray(tool["tools"])
				) {
					codexCheckfuNamespace = true
					for (const member of tool["tools"]) {
						if (
							allowedTool(member, scope.names) &&
							member["type"] === "function" &&
							isObject(member["parameters"])
						) {
							tools.push(member)
						}
					}
					continue
				}
				if (
					scope.allowNativeTools === true &&
					isObject(tool) &&
					typeof tool["type"] === "string" &&
					CODEX_NATIVE_TOOL_TYPES.has(tool["type"]) &&
					scope.disabledNativeTools?.has(tool["type"]) !== true
				) {
					tools.push(tool)
					continue
				}
				const nameAllowed =
					allowedTool(tool, scope.names) ||
					(scope.allowNativeTools === true &&
						allowedTool(tool, CODEX_NATIVE_TOOL_NAMES) &&
						scope.disabledNativeTools?.has(String(tool["name"])) !== true)
				if (
					nameAllowed &&
					isObject(tool) &&
					tool["type"] === "function" &&
					isObject(tool["parameters"])
				) {
					tools.push(tool)
				}
				continue
			}
			const nameAllowed =
				allowedTool(tool, scope.names) ||
				(scope.allowNativeTools === true &&
					allowedTool(tool, CLAUDE_NATIVE_TOOL_NAMES) &&
					scope.disabledNativeTools?.has(String(tool["name"])) !== true)
			if (
				nameAllowed &&
				isObject(tool) &&
				(tool["type"] === undefined || tool["type"] === "custom") &&
				isObject(tool["input_schema"])
			) {
				tools.push(tool)
			}
		}
	}
	if (provider === "openai") {
		const input = openAIInputForProvider(payload["input"], scope.toolContent, scope.names)
		return {
			codexCheckfuNamespace,
			body: {
				...payload,
				...(input === undefined ? {} : { input }),
				tools,
				tool_choice: "auto",
				...(allowParallel ? {} : { parallel_tool_calls: false }),
				store: false,
			},
		}
	}
	const maxTokens = payload["max_tokens"]
	const budget: unknown = payload["thinking"]
	if (
		isObject(budget) &&
		budget["type"] === "enabled" &&
		typeof budget["budget_tokens"] === "number" &&
		typeof maxTokens === "number" &&
		maxTokens !== body["max_tokens"] &&
		budget["budget_tokens"] >= maxTokens
	) {
		// An explicit thinking budget must be at least 1,024 and stay below max_tokens.
		payload["thinking"] =
			maxTokens > 1024 ? { ...budget, budget_tokens: maxTokens - 1 } : { type: "disabled" }
	}
	const thinking: unknown = payload["thinking"]
	if (isObject(thinking) && thinking["display"] === "updates") {
		// The Claude SDK requests updates. The public Messages API uses summaries.
		payload["thinking"] = { ...thinking, display: "summarized" }
	}
	const messages: unknown = payload["messages"]
	if (!Schema.is(Schema.Array(Schema.JsonObject))(messages)) {
		return undefined
	}
	// The SDK's native transcript holds this turn (and prior turns when resumed). Prepend only
	// Checkfu's published dialogue that precedes the native transcript's first user message so
	// switched-harness history is preserved without duplicating resumed Claude turns.
	const firstMessageText = (message: Schema.JsonObject | undefined): string | undefined => {
		if (message === undefined || message["role"] !== "user") {
			return undefined
		}
		const content = message["content"]
		if (typeof content === "string") {
			return content
		}
		if (!isJsonArray(content)) {
			return undefined
		}
		const texts = content.flatMap((block) =>
			isObject(block) && block["type"] === "text" && typeof block["text"] === "string"
				? [block["text"]]
				: [],
		)
		return texts.length === 0 ? undefined : texts.join("\n")
	}
	const historyPrefix = (() => {
		if (scope.deduplicateResumedHistory !== true || scope.history.length === 0) {
			return scope.history
		}
		const firstText = firstMessageText(messages[0])
		if (firstText === undefined) {
			return scope.history
		}
		for (let i = scope.history.length - 1; i >= 0; i -= 1) {
			const entry = scope.history[i]
			if (entry !== undefined && entry.role === "user" && entry.text === firstText) {
				return scope.history.slice(0, i)
			}
		}
		return scope.history
	})()
	const toolHistoryByExchange = new Map(
		(scope.toolHistory ?? []).map((entry) => [entry.historyIndex, entry.results] as const),
	)
	const prefix: Array<Schema.JsonObject> = []
	for (let index = 0; index < historyPrefix.length; index += 1) {
		const entry = historyPrefix[index]
		if (entry === undefined) {
			continue
		}
		prefix.push({ role: entry.role, content: entry.text })
		if (entry.role === "user" && index % 2 === 0) {
			const exchangeResults = toolHistoryByExchange.get(index / 2)
			if (exchangeResults !== undefined) {
				for (const result of exchangeResults) {
					prefix.push(
						{
							role: "assistant",
							content: [
								{
									type: "tool_use",
									id: result.id,
									name: result.name,
									input: result.arguments,
								},
							],
						},
						{
							role: "user",
							content: [
								{
									type: "tool_result",
									tool_use_id: result.id,
									content: result.text,
									...(result.isError ? { is_error: true } : {}),
								},
							],
						},
					)
				}
			}
		}
	}
	const recovered = anthropicMessagesWithRecoveredResults(messages, scope)
	return {
		codexCheckfuNamespace: false,
		body: {
			...payload,
			messages: [...prefix, ...anthropicMessagesWithToolImages(recovered, scope)],
			tools,
			...(tools.length > 0
				? {
						tool_choice: allowParallel
							? { type: "auto" }
							: { type: "auto", disable_parallel_tool_use: true },
					}
				: {}),
		},
	}
}

interface RestoredNamespaceItem {
	readonly changed: boolean
	readonly value: Schema.Json
}

const restoreCodexNamespaceItem = (
	item: Schema.Json,
	names: ReadonlySet<string>,
): RestoredNamespaceItem => {
	if (
		!isObject(item) ||
		item["type"] !== "function_call" ||
		typeof item["name"] !== "string" ||
		!names.has(item["name"]) ||
		item["namespace"] !== undefined
	) {
		return { changed: false, value: item }
	}
	return {
		changed: true,
		value: { ...jsonFields(item), namespace: CODEX_CHECKFU_NAMESPACE },
	}
}

const restoreCodexCheckfuNamespace = (
	event: Schema.JsonObject,
	names: ReadonlySet<string>,
): Schema.JsonObject | undefined => {
	const type = event["type"]
	if (type === "response.output_item.added" || type === "response.output_item.done") {
		const item = event["item"]
		if (item === undefined) {
			return undefined
		}
		const next = restoreCodexNamespaceItem(item, names)
		return next.changed ? { ...jsonFields(event), item: next.value } : undefined
	}
	if (type === "response.completed" || type === "response.incomplete") {
		const response = event["response"]
		if (!isObject(response) || !isJsonArray(response["output"])) {
			return undefined
		}
		let changed = false
		const output = response["output"].map((item) => {
			const next = restoreCodexNamespaceItem(item, names)
			changed ||= next.changed
			return next.value
		})
		return changed
			? { ...jsonFields(event), response: { ...jsonFields(response), output } }
			: undefined
	}
	return undefined
}

const validateOutputItem = (
	item: unknown,
	names: ReadonlySet<string>,
	allowNativeTools = false,
	allowWebSearch = false,
	disabledNativeTools?: ReadonlySet<string>,
) => {
	if (!isObject(item)) {
		throw new Error("Codex provider returned an item outside the admitted tool catalog.")
	}
	const type = item["type"]
	if (type === "function_call") {
		const namespace = item["namespace"]
		if (namespace !== undefined && namespace !== null) {
			if (namespace !== CODEX_CHECKFU_NAMESPACE || !allowedTool(item, names)) {
				throw new Error("Codex provider returned an item outside the admitted tool catalog.")
			}
			return
		}
		if (
			!allowedTool(item, names) &&
			!(
				allowNativeTools &&
				allowedTool(item, CODEX_NATIVE_TOOL_NAMES) &&
				disabledNativeTools?.has(String(item["name"])) !== true
			)
		) {
			throw new Error("Codex provider returned an item outside the admitted tool catalog.")
		}
		return
	}
	if (type === "web_search_call" && allowWebSearch) {
		return
	}
	if (
		allowNativeTools &&
		((type === "local_shell_call" && disabledNativeTools?.has("local_shell") !== true) ||
			(type === "custom_tool_call" && disabledNativeTools?.has("apply_patch") !== true))
	) {
		return
	}
	if (!["message", "reasoning"].some((kind) => kind === type)) {
		throw new Error("Codex provider returned an item outside the admitted tool catalog.")
	}
}

const validateOutput = (
	event: Schema.JsonObject,
	names: ReadonlySet<string>,
	allowNativeTools = false,
	allowWebSearch = false,
	disabledNativeTools?: ReadonlySet<string>,
) => {
	if (
		event["type"] === "response.output_item.added" ||
		event["type"] === "response.output_item.done"
	) {
		validateOutputItem(event["item"], names, allowNativeTools, allowWebSearch, disabledNativeTools)
	}
	const native = event["response"]
	if (isObject(native)) {
		const output = native["output"]
		if (Schema.is(Schema.Array(Schema.Json))(output)) {
			for (const item of output) {
				validateOutputItem(item, names, allowNativeTools, allowWebSearch, disabledNativeTools)
			}
		}
	}
	const message = event["message"]
	if (event["type"] === "message_start" && isObject(message)) {
		const content = message["content"]
		if (content !== undefined && !Schema.is(Schema.Tuple([]))(content)) {
			throw new Error("Claude provider returned content before the stream began.")
		}
	}
	if (event["type"] === "content_block_start") {
		const block = event["content_block"]
		if (!isObject(block)) {
			throw new Error("Claude provider returned a block outside the admitted tool catalog.")
		}
		const kind = block["type"]
		if (kind === "tool_use") {
			if (
				!allowedTool(block, names) &&
				!(
					allowNativeTools &&
					allowedTool(block, CLAUDE_NATIVE_TOOL_NAMES) &&
					disabledNativeTools?.has(String(block["name"])) !== true
				)
			) {
				throw new Error("Claude provider returned a block outside the admitted tool catalog.")
			}
			return
		}
		if (allowWebSearch && (kind === "server_tool_use" || kind === "web_search_tool_result")) {
			return
		}
		if (!["text", "thinking", "redacted_thinking"].some((allowed) => allowed === kind)) {
			throw new Error("Claude provider returned a block outside the admitted tool catalog.")
		}
	}
}

const completedReasoningSummary = (event: Schema.JsonObject, observe: (text: string) => void) => {
	const completion = event["response"]
	const output = isObject(completion) ? completion["output"] : undefined
	if (!isJsonArray(output)) {
		return
	}
	for (const item of output) {
		if (!isObject(item) || item["type"] !== "reasoning" || !isJsonArray(item["summary"])) {
			continue
		}
		for (const part of item["summary"]) {
			if (isObject(part) && part["type"] === "summary_text" && typeof part["text"] === "string") {
				observe(part["text"])
			}
		}
	}
}

const previewPartLimit = 128
const previewIndex = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value < previewPartLimit

const observePreview = (scope: NativeModelScope, active: () => boolean) => {
	const start = scope.startPreview
	let response = start?.()
	if (response === undefined) {
		return undefined
	}
	const assistantItems = new Set<string>()
	const textBlocks = new Set<number>()
	const parts = new Map<string, number>()
	let lastAssistantItem: string | undefined
	let finalAnswer = false
	const openAIText = (itemId: string, index: number, text: string) => {
		const key = `${itemId}/${index}`
		let part = parts.get(key)
		if (part === undefined) {
			if (parts.size >= previewPartLimit) {
				return
			}
			part = parts.size
			parts.set(key, part)
			if (lastAssistantItem !== undefined && lastAssistantItem !== itemId) {
				response?.text(part, "\n\n")
			}
			lastAssistantItem = itemId
		}
		response?.text(part, text)
	}
	return {
		event: (event: Schema.JsonObject) => {
			if (!active()) {
				return
			}
			if (event["type"] === "response.output_item.added") {
				const item = event["item"]
				if (
					isObject(item) &&
					item["type"] === "message" &&
					item["role"] === "assistant" &&
					typeof item["id"] === "string" &&
					item["id"].length <= 128
				) {
					const phase = item["phase"]
					if (phase === "final_answer" && !finalAnswer) {
						finalAnswer = true
						if (parts.size > 0) {
							response = start?.()
						}
						parts.clear()
						assistantItems.clear()
						lastAssistantItem = undefined
					}
					if (
						(phase === "final_answer" || (!finalAnswer && phase !== "commentary")) &&
						assistantItems.size < previewPartLimit
					) {
						assistantItems.add(item["id"])
					}
				}
				if (isObject(item) && item["type"] === "reasoning") {
					response?.thinking()
				}
			}
			if (
				event["type"] === "response.output_item.done" &&
				isObject(event["item"]) &&
				typeof event["item"]["id"] === "string"
			) {
				assistantItems.delete(event["item"]["id"])
			}
			if (
				event["type"] === "response.output_text.delta" &&
				typeof event["item_id"] === "string" &&
				assistantItems.has(event["item_id"]) &&
				previewIndex(event["content_index"]) &&
				typeof event["delta"] === "string" &&
				event["delta"] !== ""
			) {
				openAIText(event["item_id"], event["content_index"], event["delta"])
			}
			const index = event["index"]
			if (!previewIndex(index)) {
				return
			}
			if (event["type"] === "content_block_stop") {
				textBlocks.delete(index)
			}
			const block = event["content_block"]
			if (event["type"] === "content_block_start" && isObject(block)) {
				if (block["type"] === "text") {
					textBlocks.add(index)
				}
				if (block["type"] === "thinking" || block["type"] === "redacted_thinking") {
					response?.thinking()
				}
			}
			const delta = event["delta"]
			if (
				event["type"] === "content_block_delta" &&
				textBlocks.has(index) &&
				isObject(delta) &&
				delta["type"] === "text_delta" &&
				typeof delta["text"] === "string"
			) {
				response?.text(index, delta["text"])
			}
		},
		complete: () => {
			if (active()) {
				response?.complete()
			}
		},
	}
}

const digestEncoder = new TextEncoder()

export const modelRequestDigest = async (bodyJson: string): Promise<string> => {
	const digest = await crypto.subtle.digest("SHA-256", digestEncoder.encode(bodyJson))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const modelRequestAlreadyDispatchedResponse = () =>
	Response.json(
		{
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "The model request was already dispatched before eviction.",
			},
		},
		{ status: 409, headers: { "x-should-retry": "false" } },
	)

interface NativeDispatch {
	readonly signal: AbortSignal
	readonly requestDigest?: string
	readonly fetchUpstream: () => Promise<Response>
	readonly stream: (
		body: ReadableStream<Uint8Array>,
		settle: (counts?: ProviderTokenCounts, reported?: number) => Promise<void>,
	) => ReadableStream<Uint8Array>
}

export const makeNativeDispatch = (
	provider: string,
	scope: Omit<NativeModelScope, "history" | "names" | "startPreview">,
) => {
	let meteringFailure: "budget" | "accounting" | undefined
	let inFlight = false
	let inFlightDone: Promise<void> = Promise.resolve()
	let credentialRejected = false
	const active = () => scope.active() && scope.inputImages?.rejected() !== true
	const waitForTurn = async (signal: AbortSignal): Promise<boolean> => {
		while (inFlight && scope.allowNativeTools === true) {
			if (!active() || signal.aborted) {
				return false
			}
			const aborted = new Promise<void>((resolve) => {
				if (signal.aborted) {
					resolve()
					return
				}
				signal.addEventListener("abort", () => resolve(), { once: true })
			})
			await Promise.race([inFlightDone, aborted])
		}
		return active() && !signal.aborted
	}
	return async ({
		signal,
		requestDigest,
		fetchUpstream,
		stream,
	}: NativeDispatch): Promise<Response> => {
		const toolResultId =
			typeof scope.latestToolResultId === "function"
				? scope.latestToolResultId()
				: scope.latestToolResultId
		const toolResultIds =
			scope.inStepToolResultIds !== undefined
				? [...scope.inStepToolResultIds()]
				: toolResultId === undefined
					? []
					: [toolResultId]
		if (!active()) {
			return new Response(null, { status: 403 })
		}
		if (scope.isModelDispatchBlocked?.(requestDigest) === true) {
			return modelRequestAlreadyDispatchedResponse()
		}
		if (inFlight && scope.allowNativeTools === true) {
			if (!(await waitForTurn(signal))) {
				return new Response(null, { status: 403 })
			}
		}
		if (meteringFailure === "budget") {
			return modelSpendRefusalResponse()
		}
		if (credentialRejected) {
			return rejectedCredentialResponse()
		}
		if (inFlight || meteringFailure !== undefined) {
			return new Response(null, { status: 409 })
		}
		inFlight = true
		const turnDone = Promise.withResolvers<void>()
		inFlightDone = turnDone.promise
		const release = () => {
			inFlight = false
			turnDone.resolve()
		}
		const session_id = scope.session
		const request_id = crypto.randomUUID()
		const record = scope.record
		const cancelled = {
			session_id,
			request_id,
			usage_known: true,
			...emptyTokenCounts,
			cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			close_unadmitted: true,
		} as const satisfies SettleUsageInput
		try {
			// Keep the request ID if the runtime loses the admission reply.
			await scope.checkpoint(cancelled)
			if (!active() || signal.aborted) {
				await record.settle(cancelled)
				release()
				return new Response(null, { status: 403 })
			}
			await record.begin({
				session_id,
				request_id,
				turn: scope.turn,
				provider,
				model: scope.model,
				pricing_json: JSON.stringify(scope.pricing),
			})
		} catch (error) {
			release()
			if (isModelSpendRefused(error)) {
				meteringFailure = "budget"
				return modelSpendRefusalResponse()
			}
			meteringFailure = "accounting"
			return new Response(null, { status: 502 })
		}
		let settlement: Promise<void> | undefined
		let dispatched = false
		const dispatchedReceipt = (
			counts?: ProviderTokenCounts,
			reported?: number,
		): SettleUsageInput => ({
			session_id,
			request_id,
			usage_known: counts !== undefined,
			...(counts ?? emptyTokenCounts),
			cost:
				counts !== undefined && reported !== undefined
					? providerReportedCost(reported)
					: modelRequestCost(scope.pricing, counts),
		})
		const settle = (counts?: ProviderTokenCounts, reported?: number) =>
			(settlement ??= record
				.settle(dispatched ? dispatchedReceipt(counts, reported) : cancelled)
				.then(() => {
					if (counts !== undefined) {
						scope.observed(counts)
					}
				})
				.catch((error: unknown) => {
					meteringFailure = "accounting"
					throw error
				})
				.finally(() => {
					release()
				}))
		if (!active() || signal.aborted) {
			await settle()
			return new Response(null, { status: 403 })
		}
		try {
			await scope.checkpoint(dispatchedReceipt())
			if (!active() || signal.aborted) {
				await settle()
				return new Response(null, { status: 403 })
			}
			await scope.beforeModelDispatch?.(requestDigest)
			if (!active() || signal.aborted) {
				await settle()
				return new Response(null, { status: 403 })
			}
			// A crash after this checkpoint leaves the provider's result unknown.
			dispatched = true
			scope.onDispatch?.(toolResultId)
			scope.onDispatchIds?.(toolResultIds)
			const upstream = await fetchUpstream()
			if (upstream.status === 401) {
				credentialRejected = true
				scope.rejectedCredential?.()
			}
			if (
				!upstream.ok ||
				upstream.body === null ||
				upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
					"text/event-stream"
			) {
				void upstream.body?.cancel().catch(() => undefined)
				await settle()
				return credentialRejected
					? rejectedCredentialResponse()
					: new Response(null, { status: 502 })
			}
			return new Response(stream(upstream.body, settle), {
				headers: { "content-type": "text/event-stream" },
			})
		} catch (error) {
			await settle()
			throw error
		}
	}
}

export const makeNativeModel = (binding: NativeModelBinding, scope: NativeModelScope) => {
	const dialect = binding.format === "openai-responses" ? "openai" : "anthropic"
	const dispatch = makeNativeDispatch(binding.provider, scope)
	return async (request: Request): Promise<Response> => {
		const signal = AbortSignal.any([request.signal, scope.signal])
		const raw = await readNativeBody(request, signal)
		if (raw === null) {
			return new Response(null, { status: 413 })
		}
		const wire = decodeObject(raw)
		const projected = providerBody(wire, scope, dialect)
		if (projected === undefined) {
			return new Response(null, { status: 403 })
		}
		const { body, codexCheckfuNamespace } = projected
		const rejectedImage = rejectMissingNativeImages(
			scope.inputImages,
			wire[dialect === "anthropic" ? "messages" : "input"],
			dialect,
			scope.active,
			signal,
		)
		if (rejectedImage !== undefined) {
			return rejectedImage
		}
		const headers = new Headers(binding.headers)
		headers.set("content-type", "application/json")
		headers.set("accept", "text/event-stream")
		if (dialect === "anthropic") {
			headers.set("anthropic-version", "2023-06-01")
			if (
				binding.provider === "anthropic" &&
				"messages" in body &&
				body.messages.some((message) => {
					const outputConfig: unknown = message["output_config"]
					return (
						message["role"] === "system" &&
						isObject(outputConfig) &&
						typeof outputConfig["effort"] === "string"
					)
				})
			) {
				headers.set("anthropic-beta", "mid-conversation-output-config-2026-07-01")
			}
		}
		const bodyJson = JSON.stringify({ ...body, model: binding.model })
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
			stream: (upstream, settle) => {
				const response = scope.startResponse?.()
				const active = () => !signal.aborted && scope.active()
				const previews = observePreview(scope, active)
				let sawSummaryDelta = false
				return meteredModelStream(
					upstream,
					dialect,
					{
						active,
						signal,
						projectOutputLimit: true,
						...(dialect === "openai" && codexCheckfuNamespace
							? {
									projectEvent: (event: Schema.JsonObject) =>
										restoreCodexCheckfuNamespace(event, scope.names),
								}
							: {}),
						event: (event) => {
							validateOutput(
								event,
								scope.names,
								scope.allowNativeTools === true,
								scope.allowWebSearch === true,
								scope.disabledNativeTools,
							)
							previews?.event(event)
							if (response === undefined) {
								return
							}
							const delta = event["delta"]
							if (dialect === "openai") {
								if (
									event["type"] === "response.reasoning_summary_text.delta" &&
									typeof delta === "string"
								) {
									sawSummaryDelta ||= delta !== ""
									if (delta !== "") {
										response.reasoning(delta)
									}
								} else if (!sawSummaryDelta && event["type"] === "response.completed") {
									completedReasoningSummary(event, response.reasoning)
								}
							} else if (
								event["type"] === "content_block_delta" &&
								isObject(delta) &&
								delta["type"] === "thinking_delta" &&
								typeof delta["thinking"] === "string"
							) {
								response.reasoning(delta["thinking"])
							} else if (event["type"] === "content_block_start") {
								const block = event["content_block"]
								if (
									isObject(block) &&
									block["type"] === "thinking" &&
									typeof block["thinking"] === "string" &&
									block["thinking"] !== ""
								) {
									response.reasoning(block["thinking"])
								}
							}
						},
						complete: async (ending) => {
							await response?.complete(ending)
							if (ending.type !== "refusal") {
								previews?.complete()
							}
						},
					},
					settle,
				)
			},
		})
	}
}
