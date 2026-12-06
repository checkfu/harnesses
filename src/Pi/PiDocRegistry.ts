import { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { ModelUsage, NonNegativeInt } from "../Protocol/SessionFields.ts"

import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable"
import * as Schema from "effect/Schema"

export interface CheckfuPiDocSpec {
	readonly token: {
		readonly definition: {
			readonly kind: string
			readonly version: number
			readonly scope: "session" | "conversation" | "task"
			readonly history?: "latest" | "rewindable"
			readonly fork?: "asOf" | "current" | "initial"
			readonly family?: true
		}
	}
	readonly schema: ServiceFreeSchema
}

export const ACTIVE_USAGE_DOC_VERSION = 1 as const
const UsageCounters = Schema.Struct({
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	cache_read_input_tokens: NonNegativeInt,
	cache_creation_input_tokens: NonNegativeInt,
	cache_creation_5m_input_tokens: NonNegativeInt,
	cache_creation_1h_input_tokens: NonNegativeInt,
})
export type UsageCounters = typeof UsageCounters.Type

export const ActiveUsageState = Schema.Struct({
	operation: Schema.NullOr(Schema.String),
	turn: NonNegativeInt,
	...UsageCounters.fields,
})
export type ActiveUsageState = typeof ActiveUsageState.Type

export const SETTLED_USAGE_DOC_VERSION = 1 as const
export const SettledUsageState = ModelUsage
export type SettledUsageState = typeof SettledUsageState.Type

export const ActiveUsage = defineDoc<ActiveUsageState>({
	kind: "checkfu.active-usage",
	version: ACTIVE_USAGE_DOC_VERSION,
	checkpointWhen: () => true,
	scope: "session",
	initial: (): ActiveUsageState => ({
		operation: null,
		turn: 0,
		input_tokens: 0,
		output_tokens: 0,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: 0,
		cache_creation_5m_input_tokens: 0,
		cache_creation_1h_input_tokens: 0,
	}),
})

export const SettledUsage = defineDocFamily<SettledUsageState, SettledUsageState>({
	kind: "checkfu.settled-usage",
	version: SETTLED_USAGE_DOC_VERSION,
	checkpointWhen: () => true,
	scope: "session",
	family: true,
	initial: (usage: SettledUsageState): SettledUsageState => ({ ...usage }),
})

const PausedUsageState = Schema.Struct({
	usage: ModelUsage,
	watermark: UsageCounters,
	reportedTools: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	reportedMcpErrors: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
})
type PausedUsageState = typeof PausedUsageState.Type

export const PausedUsage = defineDocFamily<PausedUsageState, PausedUsageState>({
	kind: "checkfu.paused-usage",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	family: true,
	initial: (receipt) => ({ ...receipt }),
})

const OperationTurnState = Schema.Struct({ turn: NonNegativeInt })
type OperationTurnState = typeof OperationTurnState.Type

export const OperationTurn = defineDocFamily<OperationTurnState, number>({
	kind: "checkfu.operation-turn",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	family: true,
	initial: (turn) => ({ turn }),
})

const SystemContextState = Schema.Struct({ text: Schema.String, updated_at: NonNegativeInt })
type SystemContextState = typeof SystemContextState.Type

export const SessionSystemContext = defineDoc<SystemContextState>({
	kind: "checkfu.session-system-context",
	version: 1,
	checkpointWhen: () => true,
	scope: "session",
	initial: (): SystemContextState => ({ text: "", updated_at: 0 }),
})

const SubagentState = Schema.Struct({
	agent: Schema.String,
	builtins: Schema.optionalKey(BuiltinTools),
})
type SubagentState = typeof SubagentState.Type

/** Which listed agent a child conversation runs as; `agent` is empty for a copy of the delegating agent. */
export const SubagentDoc = defineDoc<SubagentState>({
	kind: "checkfu.subagent",
	version: 1,
	checkpointWhen: () => true,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: (): SubagentState => ({ agent: "" }),
})

export const CHECKFU_PI_DOCS: ReadonlyArray<CheckfuPiDocSpec> = Object.freeze([
	{ token: ActiveUsage, schema: ActiveUsageState },
	{ token: SettledUsage, schema: SettledUsageState },
	{ token: PausedUsage, schema: PausedUsageState },
	{ token: OperationTurn, schema: OperationTurnState },
	{ token: SessionSystemContext, schema: SystemContextState },
	{ token: SubagentDoc, schema: SubagentState },
])

type ServiceFreeSchema = Schema.Top & {
	readonly DecodingServices: never
	readonly EncodingServices: never
}
