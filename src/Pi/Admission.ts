import { NonEmptyString, PositiveInt } from "../Protocol/ProtocolSchemas.ts"
import * as Schema from "effect/Schema"
import { CredentialReference } from "../Providers/Credentials.ts"
import { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { Subagents } from "../Protocol/Subagents.ts"

export const PiAdmittedExecution = Schema.Struct({
	turn: PositiveInt,
	operationId: NonEmptyString,
	segment: PositiveInt,
	modelCredential: Schema.optionalKey(
		Schema.Struct({
			id: CredentialReference,
			provider: NonEmptyString,
		}),
	),
	builtins: Schema.optionalKey(BuiltinTools),
	subagents: Schema.optionalKey(Subagents),
})
export type PiAdmittedExecution = typeof PiAdmittedExecution.Type

export const MCP_TURN_KEY = "mcp-turn"
