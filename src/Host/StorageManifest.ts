import * as Schema from "effect/Schema"
import {
	HarnessPauseRow,
	ModelBinding,
	ReportedMcpErrors,
	ReportedTools,
} from "../Harness/AlternateTurns.ts"
import { OpenCodeProviderTerminal } from "../Harness/OpenCodeRequestUsage.ts"
import { NativeActiveLease } from "../Harness/Native/NativeRelay.ts"
import { NativeToolHistory } from "../Harness/Native/NativeToolHistory.ts"
import { ObservedToolLedgerSnapshot } from "../Harness/Native/ObservedTools.ts"
import { NativeWaitRecord } from "../Harness/Native/WaitOrchestrator.ts"
import { SubagentUsageReceipt } from "../Harness/ProviderUsageReceipts.ts"
import { SubagentStateRecord } from "../Harness/SubagentRunner.ts"
import { HarnessActionRow, HarnessActionSubagentId } from "../Harness/ToolActions.ts"
import {
	CustomStepV2Cursor,
	NativeStepCheckpoint,
	StepResultSegment,
} from "../Harness/SteppedHarness.ts"
import { CustomStepHistory } from "../Harness/CustomStepHistory.ts"
import { ToolLimitMarker } from "../Harness/ToolLimit.ts"
import { HarnessSettledTurn, HarnessTurnRequest } from "../Harness/TurnContract.ts"
import { PiAdmittedExecution } from "../Pi/Admission.ts"
import { ActionMemo } from "../Pi/PiActions.ts"
import { CHECKFU_PI_DOCS } from "../Pi/PiDocRegistry.ts"
import { piDocPersistedSchema } from "../Pi/PiDocStorage.ts"
import { McpCatalogEntry, McpTurnAdmission, McpTurnErrors } from "../Pi/PiMcpSession.ts"
import { TURN_CALLS_TABLE } from "../Pi/PiTurnCalls.ts"
import { CANCELLED_OPS_TABLE } from "../Pi/TurnFence.ts"
import { ModelUsage, PositiveInt } from "../Protocol/SessionFields.ts"

export interface HarnessStorageShape {
	readonly id: string
	readonly kind: "harness-record" | "pi-doc" | "session-table"
	readonly schema: Schema.Codec<unknown, unknown, never, never>
}

const harnessRecords = {
	action: HarnessActionRow,
	"action-subagent": HarnessActionSubagentId,
	"custom-step-history": CustomStepHistory,
	"custom-step-segment": StepResultSegment,
	"custom-step-v2": CustomStepV2Cursor,
	"mcp-catalog": McpCatalogEntry,
	"mcp-errors": McpTurnErrors,
	"mcp-turn": McpTurnAdmission,
	"model-binding": ModelBinding,
	"native-active-lease": NativeActiveLease,
	"native-active-lease-current": Schema.String,
	"native-antigravity-session": Schema.String,
	"native-claude-session": Schema.String,
	"native-codex-thread": Schema.String,
	"native-grok-session": Schema.String,
	"native-machine-token": Schema.String,
	"native-observed-tools": ObservedToolLedgerSnapshot,
	"native-step-receipt": NativeStepCheckpoint,
	"native-tool-history": NativeToolHistory,
	"native-wait": NativeWaitRecord,
	"opencode-recovery-dispatch": Schema.Literal(true),
	"opencode-provider-terminal": OpenCodeProviderTerminal,
	"pi-action-memo": ActionMemo,
	"pi-admitted-execution": PiAdmittedExecution,
	outcome: HarnessSettledTurn,
	pause: HarnessPauseRow,
	"pause-usage": ModelUsage,
	"reported-mcp-errors": ReportedMcpErrors,
	"reported-tools": ReportedTools,
	"subagent-receipt": SubagentUsageReceipt,
	"subagent-state": SubagentStateRecord,
	"subagent-usage": ModelUsage,
	"tool-limit": ToolLimitMarker,
	"tool-slot": PositiveInt,
	"turn-request": HarnessTurnRequest,
} as const

/** Shapes tracked by host deployment compatibility checks. IDs are retained across releases. */
export const harnessStorageManifest: ReadonlyArray<HarnessStorageShape> = Object.freeze([
	...CHECKFU_PI_DOCS.map((spec): HarnessStorageShape => ({
		id: `pi-doc:${spec.token.definition.kind}`,
		kind: "pi-doc",
		schema: piDocPersistedSchema(spec),
	})),
	...Object.entries(harnessRecords).map(([name, schema]): HarnessStorageShape => ({
		id: `harness-record:${name}`,
		kind: "harness-record",
		schema: Schema.toType(schema),
	})),
	{
		id: "session-table:checkfu_cancelled_ops",
		kind: "session-table",
		schema: Schema.Literal(CANCELLED_OPS_TABLE),
	},
	{
		id: "session-table:checkfu_turn_calls",
		kind: "session-table",
		schema: Schema.Literal(TURN_CALLS_TABLE),
	},
])
