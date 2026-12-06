import { AgentEffort } from "../Protocol/ModelEffort.ts"
import { PublishedTurn } from "../Protocol/PublishedTurn.ts"
import {
	EnvironmentNetworking,
	MAX_THINKING_TEXT_LENGTH,
	NonEmptyString,
} from "@checkfu/sdk/Schemas"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/Limits.ts"
import { AgentToolsText, McpServerBinding } from "../Protocol/Connectors.ts"
import { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { Subagents } from "../Protocol/Subagents.ts"
import { ModelStopReason, TurnInterrupted } from "../Protocol/TurnStops.ts"
import {
	ModelReplyBlockLengths,
	ModelUsage,
	ResourceId,
	ToolEvent,
	Unattended,
} from "../Protocol/SessionFields.ts"
import { CredentialReference } from "../Providers/Credentials.ts"
import * as Schema from "effect/Schema"

const TURN_OPERATION_PREFIX = "turn:"

export const turnOperationId = (turn: number): string => `${TURN_OPERATION_PREFIX}${turn}`

export const McpTurn = Schema.Struct({
	servers: Schema.Array(McpServerBinding),
	networking: Schema.NullOr(EnvironmentNetworking),
})
export type McpTurn = typeof McpTurn.Type

export { AgentEffort } from "../Protocol/ModelEffort.ts"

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
): boolean => harness === "pi" || (harness === "opencode" && source === "user_message")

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
	input: Schema.JsonObject,
	subagent_id: Schema.optionalKey(ResourceId),
})
export type HarnessParkedCall = typeof HarnessParkedCall.Type

export const HarnessPausedTurn = Schema.Struct({
	ok: Schema.Literal("paused"),
	calls: Schema.Array(HarnessParkedCall),
	pause_usage: Schema.optionalKey(ModelUsage),
	tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
})

export const HarnessSettledTurn = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		reply: HarnessTurnReply,
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		error: Schema.Union([HarnessTurnFailed, TurnInterrupted]),
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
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
