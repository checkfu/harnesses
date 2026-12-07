import { AgentEffort } from "../Protocol/ModelEffort.ts"
import { PublishedTurn } from "../Protocol/PublishedTurn.ts"
import {
	EnvironmentNetworking,
	MAX_THINKING_TEXT_LENGTH,
	NonEmptyString,
} from "@checkfu/sdk/Schemas"
import { isAgentHarness } from "../Protocol/HarnessIds.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/Limits.ts"
import { AgentToolsText, McpServerBinding } from "../Protocol/Connectors.ts"
import { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { Subagents } from "../Protocol/Subagents.ts"
import { ModelStopReason, TurnInterrupted } from "../Protocol/TurnStops.ts"
import {
	ModelReplyBlockLengths,
	ModelUsage,
	PermissionSource,
	ResourceId,
	ToolAnnotations,
	ToolEvent,
	ToolTitle,
	Unattended,
} from "../Protocol/SessionFields.ts"
import { CredentialReference } from "../Providers/Credentials.ts"
import * as Schema from "effect/Schema"
import { harnessCapabilities } from "./Capabilities.ts"

const TURN_OPERATION_PREFIX = "turn:"

export const turnOperationId = (turn: number): string => `${TURN_OPERATION_PREFIX}${turn}`

export const McpTurn = Schema.Struct({
	servers: Schema.Array(McpServerBinding),
	networking: Schema.NullOr(EnvironmentNetworking),
})
export type McpTurn = typeof McpTurn.Type

export { AgentEffort } from "../Protocol/ModelEffort.ts"

export const MCP_CONNECTION_FAILED = "mcp_connection_failed_error"
export const MCP_AUTHENTICATION_FAILED = "mcp_authentication_failed_error"
export const MAX_MCP_ERROR_MESSAGE_LENGTH = 1024

export const McpServerErrorType = Schema.Literals([MCP_CONNECTION_FAILED, MCP_AUTHENTICATION_FAILED])
export type McpServerErrorType = typeof McpServerErrorType.Type

/** An MCP server this turn tried and could not use. `attempt` identifies the try. */
export const McpServerError = Schema.Struct({
	mcp_server_name: Schema.String,
	type: McpServerErrorType,
	message: Schema.String.check(Schema.isMaxLength(MAX_MCP_ERROR_MESSAGE_LENGTH)),
	attempt: Schema.Finite,
})
export type McpServerError = typeof McpServerError.Type

export const McpServerErrors = Schema.Array(McpServerError)

export const mcpServerErrorKey = (error: McpServerError): string =>
	`${error.mcp_server_name}\n${error.attempt}`

export const HARNESS_IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const

/** An image the model reads, as base64 bytes. */
export const HarnessImage = Schema.Struct({
	media_type: Schema.Literals(HARNESS_IMAGE_MEDIA_TYPES),
	data: Schema.String.check(Schema.isMinLength(1)),
})
export type HarnessImage = typeof HarnessImage.Type

export const HarnessImages = Schema.Array(HarnessImage)

/** The most bytes one user input or one custom tool result with images takes as JSON, text included. */
export const MAX_IMAGE_INPUT_BYTES = 1_500_000

/** The harness-side capability. The selected model must also accept images. */
export const harnessAcceptsImages = (
	harness: string,
	source: "user_message" | "custom_tool_result",
): boolean =>
	isAgentHarness(harness) &&
	harnessCapabilities[harness].images[source === "user_message" ? "user" : "toolResult"]

/** Use one operation ID per numbered turn and reuse it when retrying that turn. */
export const HarnessTurnRequest = Schema.Struct({
	harness: Schema.optionalKey(NonEmptyString),
	repliesOnly: Schema.optionalKey(Schema.Literal(true)),
	modelCredentialId: Schema.optionalKey(CredentialReference),
	operationId: Schema.String,
	turn: Schema.Finite,
	provider: Schema.String.check(Schema.isMinLength(1)),
	modelId: Schema.String,
	effort: Schema.optionalKey(AgentEffort),
	system: Schema.NullOr(Schema.String),
	systemContext: Schema.optionalKey(Schema.String),
	unattended: Schema.optionalKey(Unattended),
	text: Schema.String,
	images: Schema.optionalKey(HarnessImages),
	unpublishedOperationIds: Schema.Array(Schema.String),
	published: Schema.optionalKey(Schema.Array(PublishedTurn)),
	mcp: Schema.optionalKey(McpTurn),
	tools: Schema.optionalKey(AgentToolsText),
	builtins: Schema.optionalKey(BuiltinTools),
	subagents: Schema.optionalKey(Subagents),
})
export type HarnessTurnRequest = typeof HarnessTurnRequest.Type

export const HarnessTurnReply = Schema.Struct({
	response_started_at: Schema.optionalKey(Schema.Int),
	thinking: Schema.NullOr(Schema.String.check(Schema.isMaxLength(MAX_THINKING_TEXT_LENGTH))),
	truncated: Schema.optionalKey(Schema.Literal(true)),
	text: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	text_block_lengths: Schema.optionalKey(ModelReplyBlockLengths),
	...ModelUsage.fields,
	stop_reason: ModelStopReason,
})

export const HarnessTurnFailed = Schema.TaggedStruct("TurnFailed", {
	error_type: Schema.String,
	message: Schema.String,
	terminal: Schema.Boolean,
	model_usage: Schema.optionalKey(ModelUsage),
})

export const HarnessParkedCall = Schema.Struct({
	tool_use_id: Schema.String,
	awaits: Schema.Literals(["confirmation", "result"]),
	name: Schema.String,
	mcp_server_name: Schema.String,
	tool_title: Schema.optionalKey(ToolTitle),
	tool_annotations: Schema.optionalKey(ToolAnnotations),
	permission_source: Schema.optionalKey(PermissionSource),
	input: Schema.JsonObject,
	subagent_id: Schema.optionalKey(ResourceId),
})
export type HarnessParkedCall = typeof HarnessParkedCall.Type

export const HarnessPausedTurn = Schema.Struct({
	ok: Schema.Literal("paused"),
	calls: Schema.Array(HarnessParkedCall),
	pause_usage: Schema.optionalKey(ModelUsage),
	tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
	mcp_errors: Schema.optionalKey(McpServerErrors),
})

export const HarnessSettledTurn = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		reply: HarnessTurnReply,
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
		mcp_errors: Schema.optionalKey(McpServerErrors),
		mcp_tool_bytes: Schema.optionalKey(Schema.Int),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		error: Schema.Union([HarnessTurnFailed, TurnInterrupted]),
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
		mcp_errors: Schema.optionalKey(McpServerErrors),
		mcp_tool_bytes: Schema.optionalKey(Schema.Int),
	}),
])
export const HarnessTurnOutcome = Schema.Union([...HarnessSettledTurn.members, HarnessPausedTurn])
export type HarnessTurnOutcome = typeof HarnessTurnOutcome.Type

export const HarnessActionAnswer = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("confirmation"),
		allow: Schema.Boolean,
		deny_message: Schema.String,
	}),
	Schema.Struct({
		type: Schema.Literal("result"),
		text: Schema.String,
		images: Schema.optionalKey(HarnessImages),
		is_error: Schema.Boolean,
	}),
])

/** The harness cannot take this answer as given, so it delivered nothing. */
export class HarnessAnswerRefused extends Schema.TaggedError<
	HarnessAnswerRefused,
	{ readonly brand: unique symbol }
>()("HarnessAnswerRefused", { error_type: Schema.String, message: Schema.String }) {}

export const HarnessRecoveredTurn = Schema.NullOr(HarnessTurnOutcome)
