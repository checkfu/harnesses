import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import {
	McpServerName,
	PositiveInt,
	ResourceId,
	TextBlock,
	ToolRejection,
} from "@checkfu/sdk/Schemas"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_INPUT_JSON_LENGTH } from "./Limits.ts"

export {
	ModelUsage,
	MessageText,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
	ToolRejection,
} from "@checkfu/sdk/Schemas"
export type { TextBlock } from "@checkfu/sdk/Schemas"
export { MAX_IDENTIFIER_LENGTH } from "@checkfu/sdk/Schemas"
export {
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_TOOL_CALLS_PER_TURN,
	MAX_TOOL_INPUT_JSON_LENGTH,
} from "./Limits.ts"

export const ModelReplyBlockLengths = Schema.Array(PositiveInt).check(
	Schema.isMinLength(2),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
)

export const MAX_ACTION_INPUT_JSON_LENGTH = 65_536
export const MAX_TOOL_RESULT_TEXT_LENGTH = 16_384
export const MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH = 100_000
export const MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH = 1_048_576

export const ToolInput = Schema.String.check(Schema.isMaxLength(MAX_TOOL_INPUT_JSON_LENGTH)).pipe(
	Schema.decodeTo(Schema.Unknown, SchemaTransformation.fromJsonString()),
	Schema.decodeTo(Schema.JsonObject),
)

export const ActionInput = Schema.String.check(
	Schema.isMaxLength(MAX_ACTION_INPUT_JSON_LENGTH),
).pipe(
	Schema.decodeTo(Schema.Unknown, SchemaTransformation.fromJsonString()),
	Schema.decodeTo(Schema.JsonObject),
)

export const ToolResultText = Schema.String.check(Schema.isMaxLength(16_384))

export const MAX_TOOL_TITLE_LENGTH = 120

export const ToolTitle = Schema.String.check(
	Schema.makeFilter((title) => Array.from(title).length <= MAX_TOOL_TITLE_LENGTH),
)

export const ToolAnnotations = Schema.Struct({
	read_only: Schema.optionalKey(Schema.Boolean),
	destructive: Schema.optionalKey(Schema.Boolean),
	idempotent: Schema.optionalKey(Schema.Boolean),
})
export type ToolAnnotations = typeof ToolAnnotations.Type

export const PermissionSource = Schema.Literals(["configured", "default", "annotation", "method"])
export type PermissionSource = typeof PermissionSource.Type

export const ToolUse = Schema.Struct({
	type: Schema.Literal("tool_use"),
	tool_use_id: ResourceId,
	name: ResourceId,
	input: ToolInput,
	truncated: Schema.optionalKey(Schema.Literal(true)),
	mcp_server_name: Schema.optionalKey(McpServerName),
	tool_title: Schema.optionalKey(ToolTitle),
	tool_annotations: Schema.optionalKey(ToolAnnotations),
	permission_source: Schema.optionalKey(PermissionSource),
	evaluated_permission: Schema.optionalKey(Schema.Literal("allow")),
	subagent_id: Schema.optionalKey(ResourceId),
})
export type ToolUse = typeof ToolUse.Type

export const ToolResult = Schema.Struct({
	type: Schema.Literal("tool_result"),
	tool_use_id: ResourceId,
	content: Schema.Array(TextBlock),
	is_error: Schema.Boolean,
	truncated: Schema.optionalKey(Schema.Literal(true)),
	rejected: Schema.optionalKey(ToolRejection),
	mcp: Schema.optionalKey(Schema.Literal(true)),
	unconfirmed: Schema.optionalKey(Schema.Literal(true)),
	subagent_id: Schema.optionalKey(ResourceId),
})
export type ToolResult = typeof ToolResult.Type

export const ToolEvent = Schema.Union([ToolUse, ToolResult])
export type ToolEvent = typeof ToolEvent.Type

export const Unattended = Schema.Struct({
	custom_tools: Schema.Literals(["refuse", "wait"]),
	// Earlier unattended Sessions refused approvals without storing a policy.
	approvals: Schema.optionalKey(Schema.Literals(["refuse", "wait"])),
})
export type Unattended = typeof Unattended.Type
