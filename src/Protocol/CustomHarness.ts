import * as Schema from "effect/Schema"
import { MAX_MESSAGE_TEXT_LENGTH } from "./Limits.ts"
import { AgentEffort } from "./ModelEffort.ts"

export const CUSTOM_HARNESS_VERSION = 1
// Version 1 endpoints and hosts both use this wire limit.
export const MAX_CUSTOM_HARNESS_TOOL_CALLS = 64
export const MAX_CUSTOM_HARNESS_TOOL_ARGUMENT_LENGTH = 16_384
export const MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH = 8192
export const MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES = 16
export const MAX_CUSTOM_HARNESS_REQUEST_BYTES = 1024 * 1024
export const MAX_CUSTOM_HARNESS_RESPONSE_BYTES = 128 * 1024

const Version = Schema.Literal(CUSTOM_HARNESS_VERSION)
const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))
const Identity = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const Message = Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH))

const ToolArguments = Schema.JsonObject.check(
	Schema.makeFilter((input) =>
		JSON.stringify(input).length <= MAX_CUSTOM_HARNESS_TOOL_ARGUMENT_LENGTH
			? undefined
			: "Tool arguments exceed the custom harness limit.",
	),
)

export const CustomHarnessToolResult = Schema.Struct({
	id: Name,
	name: Name,
	arguments: ToolArguments,
	text: Schema.String.check(Schema.isMaxLength(MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH)),
	is_error: Schema.Boolean,
	truncated: Schema.optionalKey(Schema.Literal(true)),
})
export type CustomHarnessToolResult = typeof CustomHarnessToolResult.Type

export const CustomHarnessRequest = Schema.Struct({
	version: Version,
	session_id: Identity,
	operation_id: Identity,
	step: Schema.Int.check(
		Schema.isGreaterThanOrEqualTo(1),
		Schema.isLessThanOrEqualTo(MAX_CUSTOM_HARNESS_TOOL_CALLS + 1),
	),
	model: Identity,
	effort: Schema.optionalKey(AgentEffort),
	system: Schema.NullOr(Schema.String),
	system_context: Schema.optionalKey(Schema.String),
	input: Schema.String,
	history: Schema.Array(Schema.Struct({ user: Message, assistant: Message })).check(
		Schema.isMaxLength(MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES),
	),
	tools: Schema.Array(
		Schema.Struct({ name: Name, description: Schema.String, parameters: Schema.JsonObject }),
	),
	tool_results: Schema.Array(CustomHarnessToolResult).check(
		Schema.isMaxLength(MAX_CUSTOM_HARNESS_TOOL_CALLS),
	),
})
export type CustomHarnessRequest = typeof CustomHarnessRequest.Type

const TokenCount = Schema.optionalKey(
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000_000)),
)

export const CustomHarnessResponse = Schema.Union([
	Schema.Struct({
		version: Version,
		type: Schema.Literal("reply"),
		text: Message,
		truncated: Schema.optionalKey(Schema.Literal(true)),
		stop_reason: Schema.optionalKey(Schema.Literals(["end_turn", "refusal"])),
		usage: Schema.optionalKey(
			Schema.Struct({
				input_tokens: TokenCount,
				output_tokens: TokenCount,
				cache_read_input_tokens: TokenCount,
				cache_creation_input_tokens: TokenCount,
			}),
		),
	}),
	Schema.Struct({
		version: Version,
		type: Schema.Literal("tool_call"),
		id: Name,
		name: Name,
		arguments: ToolArguments,
	}),
	Schema.Struct({ version: Version, type: Schema.Literal("error") }),
])
export type CustomHarnessResponse = typeof CustomHarnessResponse.Type

export const CUSTOM_HARNESS_STREAM_TYPE = "application/x-ndjson"
export const CustomHarnessStreamFrame = Schema.Union([
	Schema.Struct({ version: Version, type: Schema.Literal("text_delta"), text: Message }),
	Schema.Struct({ version: Version, type: Schema.Literal("thinking_start") }),
	...CustomHarnessResponse.members,
])
export type CustomHarnessStreamFrame = typeof CustomHarnessStreamFrame.Type
