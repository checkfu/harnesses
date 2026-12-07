import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { clampToolTitle } from "../Protocol/ToolEventBounds.ts"
import type { ToolDisplay } from "../Protocol/ToolEventBounds.ts"

export const McpToolAnnotations = Schema.Struct({
	readOnlyHint: Schema.optionalKey(Schema.Boolean),
	destructiveHint: Schema.optionalKey(Schema.Boolean),
	idempotentHint: Schema.optionalKey(Schema.Boolean),
})

export const McpToolDescriptor = Schema.Struct({
	name: Schema.String,
	title: Schema.optionalKey(Schema.String),
	description: Schema.String,
	inputSchema: Schema.JsonObject,
	outputSchema: Schema.optionalKey(Schema.JsonObject),
	annotations: Schema.optionalKey(McpToolAnnotations),
})
export type McpToolDescriptor = typeof McpToolDescriptor.Type

export const toolDisplay = ({ title, annotations }: McpToolDescriptor): ToolDisplay => {
	const shown = {
		...(annotations?.readOnlyHint === undefined ? {} : { read_only: annotations.readOnlyHint }),
		...(annotations?.destructiveHint === undefined
			? {}
			: { destructive: annotations.destructiveHint }),
		...(annotations?.idempotentHint === undefined
			? {}
			: { idempotent: annotations.idempotentHint }),
	}
	return {
		...(title === undefined ? {} : { title: clampToolTitle(title) }),
		...(Object.keys(shown).length === 0 ? {} : { annotations: shown }),
	}
}

export const McpToolDescriptors = Schema.Array(McpToolDescriptor)

export const McpContent = Schema.Union([
	Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
	Schema.Struct({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String }),
])
export type McpContent = typeof McpContent.Type

export const McpFailureKind = Schema.Literals(["connection", "authentication"])
export type McpFailureKind = typeof McpFailureKind.Type

export const McpFailure = Schema.Struct({
	ok: Schema.Literal(false),
	kind: McpFailureKind,
	message: Schema.String,
	tooLarge: Schema.optionalKey(Schema.Boolean),
	interrupted: Schema.optionalKey(Schema.Boolean),
	busy: Schema.optionalKey(Schema.Boolean),
	unconfirmed: Schema.optionalKey(Schema.Literal(true)),
})
export type McpFailure = typeof McpFailure.Type

export const unconfirmedMcp = (failure: McpFailure) => ({ ...failure, unconfirmed: true as const })

export const MCP_UNCONFIRMED_KEY = "checkfu.mcp-outcome-unconfirmed"

export const MCP_PUBLISHED_KEY = "checkfu.mcp-published"

const PublishedResult = Schema.Struct({
	content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
	truncated: Schema.optionalKey(Schema.Literal(true)),
})
const decodePublished = Schema.decodeUnknownOption(PublishedResult)

export const publishedIn = (details: unknown): typeof PublishedResult.Type | undefined =>
	typeof details === "object" && details !== null && MCP_PUBLISHED_KEY in details
		? Option.getOrUndefined(decodePublished(details[MCP_PUBLISHED_KEY]))
		: undefined

const MCP_CHECK_OUTCOME =
	"The tool may have changed provider state. Check the provider before retrying."

export const mcpFailureText = (failure: Pick<McpFailure, "message" | "unconfirmed">): string =>
	failure.unconfirmed === true ? `${MCP_CHECK_OUTCOME} ${failure.message}` : failure.message

export const McpListOutcome = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true), tools: Schema.optionalKey(McpToolDescriptors) }),
	McpFailure.mapFields((fields) => ({
		...fields,
		credentialEnded: Schema.optionalKey(Schema.Literal(true)),
	})),
])
export type McpListOutcome = typeof McpListOutcome.Type

export const McpCallOutcome = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		content: Schema.Array(McpContent),
		structuredContent: Schema.optionalKey(Schema.Json),
		isError: Schema.Boolean,
	}),
	McpFailure,
])
export type McpCallOutcome = typeof McpCallOutcome.Type

export const MCP_CREDENTIAL_ENDED =
	"The credential for this MCP server is no longer available because it or its Vault was archived or deleted. Select an active credential to try again."

export const MCP_CREDENTIAL_EMPTY =
	"The credential for this MCP server holds no secret. Send its token again with an update to the credential."

export const MCP_CALL_TIMEOUT_MS = 300_000
export const MCP_RELAY_TIMEOUT_MS = MCP_CALL_TIMEOUT_MS + 5_000
export const MCP_LIST_TIMEOUT_MS = 10_000

export const mcpTimedOut = (ms: number): McpFailure => ({
	ok: false,
	kind: "connection",
	message: `The MCP server did not answer within ${ms / 1000} seconds.`,
})

export const withMcpDeadline = <A>(
	request: (signal: AbortSignal) => Promise<A>,
	signal: AbortSignal | undefined,
	ms = MCP_LIST_TIMEOUT_MS,
	timedOut: () => A | McpFailure = () => mcpTimedOut(ms),
): Promise<A | McpFailure> =>
	Effect.runPromise(
		Effect.promise((deadline) =>
			request(signal === undefined ? deadline : AbortSignal.any([signal, deadline])),
		).pipe(Effect.timeoutOption(ms), Effect.map(Option.getOrElse(timedOut))),
	)

export const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024
export const MAX_TOOL_LIST_BYTES = 256 * 1024

export interface McpCallScope {
	readonly turn: number
	readonly signal?: AbortSignal | undefined
	readonly budget: { bytes: number; readonly limit: number; exceeded: boolean }
	readonly sent: Set<string>
	readonly dispatch: { attempted: boolean }
}

export const mcpCallScope = (turn: number, limit: number, signal?: AbortSignal): McpCallScope => ({
	turn,
	signal,
	budget: { bytes: 0, limit, exceeded: false },
	sent: new Set(),
	dispatch: { attempted: false },
})

export const McpCall = Context.Reference<McpCallScope>("checkfu/McpCall", {
	defaultValue: () => mcpCallScope(-1, 0),
})

export interface McpPass {
	readonly headers: ReadonlyArray<readonly [string, string]>
	readonly secrets: ReadonlyArray<string>
	readonly valid?: () => boolean
	readonly rejected?: () => void
}

export const NO_CREDENTIAL: McpPass = { headers: [], secrets: [] }

export interface McpRefusal {
	readonly refused: string
	readonly kind: McpFailureKind
}

export type McpExit = (
	url: string,
	scope: McpCallScope,
) => McpPass | McpRefusal | Promise<McpPass | McpRefusal>
