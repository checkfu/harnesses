import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_INPUT_JSON_LENGTH } from "./Limits.ts"
export { toolDeclarationsExceedBudget } from "./Limits.ts"
import { HarnessImages } from "./ImageInput.ts"
import { AgentEffort } from "./ModelEffort.ts"
import * as Schema from "effect/Schema"
import * as Tuple from "effect/Tuple"

export { NATIVE_HARNESS_PORT, NATIVE_RELAY_ORIGIN } from "./NativeControl.ts"
export const MAX_NATIVE_REQUEST_BYTES = 8 * 1024 * 1024
export const MAX_NATIVE_CAPABILITIES_BYTES = 4 * 1024
export const NATIVE_STEP_PROTOCOL = 1

export const NATIVE_FAILURE_HEADER = "x-checkfu-native-failure"
export const NATIVE_STEP_RECEIPT_HEADER = "x-checkfu-native-step-receipt"
export const NATIVE_STEP_RECEIPTS = "step-receipts"
export const NATIVE_STEP_REATTACH = "step-reattach"
export const NATIVE_PARALLEL_TOOL_PAUSES = "parallel-tool-pauses"
export const NATIVE_TOOL_HISTORY = "tool-history"
export const NATIVE_STEP_ID_HEADER = "x-checkfu-native-step-id"
export const NATIVE_REATTACH_HEADER = "x-checkfu-native-reattach"
export const NATIVE_ANTIGRAVITY_LAZY_TOOLS = "antigravity-lazy-tools"
export const NATIVE_ANTIGRAVITY_LAZY_HEADER = "x-checkfu-native-antigravity-lazy-tools"
export const NATIVE_CODEX_USER_IMAGES = "codex-user-images"
export const NATIVE_MANAGED_USER_IMAGES = "managed-user-images"
export const NATIVE_CLAUDE_USER_IMAGES = "claude-user-images"
export const NATIVE_CLAUDE_G2 = "claude-g2"
export const NATIVE_CODEX_G2 = "codex-g2"
export const NATIVE_GROK_G2 = "grok-g2"
export const NATIVE_ANTIGRAVITY_G2 = "antigravity-g2"
export const NATIVE_USER_IMAGE_FEATURE = {
	codex: NATIVE_CODEX_USER_IMAGES,
	"claude-code": NATIVE_CLAUDE_USER_IMAGES,
	antigravity: NATIVE_MANAGED_USER_IMAGES,
	"grok-build": NATIVE_MANAGED_USER_IMAGES,
} as const
export const nativeStepReceiptToken = Symbol("native-step-receipt")
export const isNativeStepReceiptToken = Schema.is(Schema.String.check(Schema.isUUID()))
export const nativeStepId = Symbol("native-step-id")
export const isNativeStepId = Schema.is(
	Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)),
)

export const NativeFailureReason = Schema.Literals([
	"invalid_step",
	"invalid_result",
	"engine_failure",
	"claude_identity_mismatch",
	"claude_transcript_failure",
	"claude_missing_result",
	"claude_rejected_result",
	"claude_replay_missing",
	"claude_replay_mismatch",
	"claude_unknown_tool",
	"claude_parallel_tool",
	"claude_deferred_mismatch",
	"claude_deferred_missing",
	"claude_sdk_failure",
	"claude_startup_failure",
	"claude_process_killed",
	"claude_process_exit",
	"claude_spawn_failure",
	"claude_sdk_after_result",
	"claude_error_during_execution",
	"claude_error_max_turns",
	"claude_error_max_budget_usd",
	"claude_error_max_structured_output_retries",
	"acp_spawn_failure",
	"acp_process_killed",
	"acp_initialize_exit",
	"acp_initialize_failure",
	"acp_protocol_mismatch",
	"acp_session_exit",
	"acp_session_failure",
	"acp_prompt_exit",
	"acp_prompt_failure",
	"acp_incomplete_turn",
])
export type NativeFailureReason = typeof NativeFailureReason.Type

export class NativeEngineFailure extends Schema.TaggedError<
	NativeEngineFailure,
	{ readonly brand: unique symbol }
>()("NativeEngineFailure", { reason: NativeFailureReason }) {}

export const isNativeEngineFailure = Schema.is(NativeEngineFailure)

export class NativeStepImagesUnsupported extends Error {
	override readonly name = "NativeStepImagesUnsupported"
}

const NonEmpty = Schema.String.check(Schema.isMinLength(1))
const ProtocolVersion = Schema.Int.check(Schema.isGreaterThan(0))

export const NativeCapabilities = Schema.Struct({
	protocol: Schema.Tuple([ProtocolVersion, ProtocolVersion]),
	features: Schema.Array(NonEmpty),
}).check(Schema.makeFilter(({ protocol: [minimum, maximum] }) => minimum <= maximum))
export type NativeCapabilities = typeof NativeCapabilities.Type

export const NativeTool = Schema.Struct({
	name: NonEmpty,
	description: Schema.String,
	parameters: Schema.JsonObject,
	readOnlyHint: Schema.optionalKey(Schema.Boolean),
})

const ToolIdentifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))
const ToolCallFields = {
	id: ToolIdentifier,
	name: ToolIdentifier,
	arguments: Schema.JsonObject.check(
		Schema.makeFilter((args) => JSON.stringify(args).length <= MAX_TOOL_INPUT_JSON_LENGTH),
	),
}

export const NativeToolResult = Schema.Struct({
	...ToolCallFields,
	text: Schema.String,
	isError: Schema.Boolean,
})

export const NativeHistoricalToolTurn = Schema.Struct({
	historyIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	results: Schema.Array(NativeToolResult),
})
export type NativeHistoricalToolTurn = typeof NativeHistoricalToolTurn.Type

export const NativeObservedTool = Schema.Struct({
	id: NonEmpty,
	name: NonEmpty,
	input: Schema.JsonObject,
	output: Schema.String,
	isError: Schema.Boolean,
})
export type NativeObservedTool = typeof NativeObservedTool.Type

export const NativeInlineToolRequest = Schema.Struct({
	...ToolCallFields,
})
export type NativeInlineToolRequest = typeof NativeInlineToolRequest.Type

export const NativeInlineToolContentPart = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("text"),
		text: Schema.String,
	}),
	Schema.Struct({
		type: Schema.Literal("image"),
		data: Schema.String,
		mimeType: Schema.String,
	}),
])
export type NativeInlineToolContentPart = typeof NativeInlineToolContentPart.Type

export const NativeInlineToolResponse = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("result"),
		text: Schema.String,
		isError: Schema.Boolean,
		truncated: Schema.optionalKey(Schema.Literal(true)),
		content: Schema.optionalKey(Schema.Array(NativeInlineToolContentPart)),
	}),
	Schema.Struct({
		kind: Schema.Literal("paused"),
	}),
	Schema.Struct({
		kind: Schema.Literal("tool_limit"),
	}),
])
export type NativeInlineToolResponse = typeof NativeInlineToolResponse.Type

const NativeStepFields = {
	turn: Schema.Int.check(Schema.isGreaterThan(0)),
	model: NonEmpty,
	effort: Schema.optionalKey(AgentEffort),
	instructions: Schema.String,
	input: Schema.String,
	images: Schema.optionalKey(HarnessImages),
	relayToken: NonEmpty,
	history: Schema.Array(
		Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String }),
	),
	toolHistory: Schema.optionalKey(Schema.Array(NativeHistoricalToolTurn)),
	tools: Schema.Array(NativeTool),
	results: Schema.Array(NativeToolResult),
	disabledBuiltins: Schema.optionalKey(Schema.Array(NonEmpty)),
	env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}

export const VendorHarness = Schema.Literals(["antigravity", "grok-build"])
export type VendorHarness = typeof VendorHarness.Type

export const VendorStepRequest = Schema.Struct({
	...NativeStepFields,
	harness: VendorHarness,
	nativeTools: Schema.optionalKey(Schema.Boolean),
	workspaceDir: Schema.optionalKey(NonEmpty),
	allowWebSearch: Schema.optionalKey(Schema.Boolean),
	grokSessionId: Schema.optionalKey(NonEmpty),
	antigravityConversationId: Schema.optionalKey(NonEmpty),
})
export type VendorStepRequest = typeof VendorStepRequest.Type

export const NativeStepRequest = Schema.Union([
	VendorStepRequest,
	Schema.Struct({
		...NativeStepFields,
		harness: Schema.Literal("codex"),
		nativeTools: Schema.optionalKey(Schema.Boolean),
		workspaceDir: Schema.optionalKey(NonEmpty),
		allowWebSearch: Schema.optionalKey(Schema.Boolean),
		codexThreadId: Schema.optionalKey(NonEmpty),
	}),
	Schema.Struct({
		...NativeStepFields,
		harness: Schema.Literal("claude-code"),
		nativeSession: Schema.String.check(Schema.isUUID()),
		nativeTools: Schema.optionalKey(Schema.Boolean),
		workspaceDir: Schema.optionalKey(NonEmpty),
		allowWebSearch: Schema.optionalKey(Schema.Boolean),
		resumeNativeSession: Schema.optionalKey(Schema.Boolean),
	}),
])
export type NativeStepRequest = typeof NativeStepRequest.Type
export type NativeStepDispatch = NativeStepRequest & {
	readonly [nativeStepReceiptToken]?: string
	readonly [nativeStepId]?: string
}

export const managedStepPrompt = (
	step: Pick<VendorStepRequest, "history" | "input" | "results" | "toolHistory">,
) =>
	JSON.stringify({
		history: step.history,
		...(step.toolHistory === undefined || step.toolHistory.length === 0
			? {}
			: {
					historical_tool_calls: step.toolHistory.map(({ historyIndex, results }) => ({
						exchange_index: historyIndex,
						tool_calls: results.map(({ id, name, arguments: args, text, isError }) => ({
							id,
							name,
							arguments: args,
							result: text,
							is_error: isError,
						})),
					})),
				}),
		task: step.input,
		completed_tool_calls: step.results.map(({ id, name, arguments: args, text, isError }) => ({
			id,
			name,
			arguments: args,
			result: text,
			is_error: isError,
		})),
	})

export const NativeToolCallItem = Schema.Struct({
	...ToolCallFields,
})
export type NativeToolCallItem = typeof NativeToolCallItem.Type

export const NativeToolCall = Schema.Struct({
	type: Schema.Literal("tool_call"),
	...ToolCallFields,
	observedTools: Schema.optionalKey(Schema.Array(NativeObservedTool)),
	codexThreadId: Schema.optionalKey(NonEmpty),
	grokSessionId: Schema.optionalKey(NonEmpty),
	antigravityConversationId: Schema.optionalKey(NonEmpty),
})
export const NativeToolCalls = Schema.Struct({
	type: Schema.Literal("tool_calls"),
	calls: Schema.Array(NativeToolCallItem).check(Schema.isMinLength(1)),
	observedTools: Schema.optionalKey(Schema.Array(NativeObservedTool)),
	codexThreadId: Schema.optionalKey(NonEmpty),
	grokSessionId: Schema.optionalKey(NonEmpty),
	antigravityConversationId: Schema.optionalKey(NonEmpty),
})
export type NativeToolCalls = typeof NativeToolCalls.Type
export const NativeStepResult = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("reply"),
		text: Schema.String,
		observedTools: Schema.optionalKey(Schema.Array(NativeObservedTool)),
		codexThreadId: Schema.optionalKey(NonEmpty),
		grokSessionId: Schema.optionalKey(NonEmpty),
		antigravityConversationId: Schema.optionalKey(NonEmpty),
	}),
	NativeToolCall,
	NativeToolCalls,
])
export type NativeStepResult = typeof NativeStepResult.Type

const withProtocol = Schema.fieldsAssign({
	protocol: Schema.optionalKey(Schema.Literal(NATIVE_STEP_PROTOCOL)),
})
export const NativeStepWireRequest = NativeStepRequest.mapMembers(Tuple.map(withProtocol))
export const NativeStepWireResult = NativeStepResult.mapMembers(Tuple.map(withProtocol))

const encodeResult = Schema.encodeExit(Schema.fromJsonString(NativeStepResult))
const encodeWireResult = Schema.encodeExit(Schema.fromJsonString(NativeStepWireResult))

const boundNativeStepResult = (result: NativeStepResult): NativeStepResult => {
	if (result.type !== "reply" || result.text.length <= MAX_MESSAGE_TEXT_LENGTH) {
		return result
	}
	// Keep the first code point beyond the visible limit so the receiver can detect truncation.
	const overflow = result.text.codePointAt(MAX_MESSAGE_TEXT_LENGTH) ?? 0
	const end = MAX_MESSAGE_TEXT_LENGTH + (overflow > 0xff_ff ? 2 : 1)
	return {
		...result,
		type: "reply",
		text: result.text.slice(0, end),
	}
}

export const encodeNativeStepResult = (
	result: NativeStepResult,
	protocol?: typeof NATIVE_STEP_PROTOCOL,
) => {
	const bounded = boundNativeStepResult(result)
	return protocol === undefined ? encodeResult(bounded) : encodeWireResult({ ...bounded, protocol })
}

export const NativeTranscriptKey = Schema.Struct({
	projectKey: NonEmpty,
	sessionId: Schema.String.check(Schema.isUUID()),
	subpath: Schema.optionalKey(NonEmpty),
})

export const NativeTranscriptAppend = Schema.Struct({
	key: NativeTranscriptKey,
	entries: Schema.Array(Schema.JsonObject),
})

export const NativeTranscriptLoad = Schema.NullOr(Schema.Array(Schema.JsonObject))

const toolAlias = (name: string, index: number) =>
	`cf${index}_${name.replaceAll(/[^A-Za-z0-9_-]/gu, "_").slice(0, 36)}`

export const nativeToolAliases = (tools: ReadonlyArray<typeof NativeTool.Type>) =>
	tools.map((tool, index) => ({ ...tool, alias: toolAlias(tool.name, index) }))

export const antigravityFunctionPrefix = "mcp_checkfu_"

export const antigravityToolAliases = (tools: ReadonlyArray<typeof NativeTool.Type>) => {
	const aliased = nativeToolAliases(tools)
	const reserved = new Set(aliased.map(({ alias }) => alias))
	return aliased.map((tool) => ({
		...tool,
		alias:
			/^[A-Za-z0-9_-]{1,52}$/u.test(tool.name) && !reserved.has(tool.name) ? tool.name : tool.alias,
	}))
}
