import type { ModelUsage } from "../Protocol/SessionFields.ts"
import type { AgentHarness } from "../Protocol/HarnessIds.ts"
import type { HarnessTurnOutcome, HarnessTurnRequest } from "./TurnContract.ts"

export type AlternateHarness = Exclude<AgentHarness, "pi">

export type HarnessParkedOutcome = Extract<HarnessTurnOutcome, { readonly ok: "paused" }> & {
	readonly model_usage?: ModelUsage
}

export type HarnessDriverOutcome =
	| Exclude<HarnessTurnOutcome, { readonly ok: "paused" }>
	| HarnessParkedOutcome

export type HarnessSubmissionFailure = Extract<HarnessTurnOutcome, { readonly ok: false }>

export interface HarnessTurnDriver {
	/** By default, settlement reports usage since its preceding settlement. */
	readonly usageIsSegmentTotal?: true
	readonly submit: (
		request: HarnessTurnRequest,
		signal: AbortSignal,
	) => Promise<void | HarnessSubmissionFailure>
	readonly settle: (
		request: HarnessTurnRequest,
		signal: AbortSignal,
		segment?: number,
	) => Promise<HarnessDriverOutcome | null>
	readonly abort: (operationId: string) => Promise<boolean>
	readonly alarm: () => Promise<void>
}

export const interruptedTurn = {
	ok: false,
	error: { _tag: "TurnInterrupted" },
} as const satisfies HarnessTurnOutcome

export const failedHarnessTurn = (
	error_type: string,
	message: string,
	terminal = false,
	model_usage?: ModelUsage,
): Extract<HarnessTurnOutcome, { readonly ok: false }> => ({
	ok: false,
	error: {
		_tag: "TurnFailed",
		error_type,
		message,
		terminal,
		...(model_usage === undefined ? {} : { model_usage }),
	},
})

export const unavailableModelCredential = () =>
	failedHarnessTurn(
		"model_credential_unavailable",
		"This session’s model credential is no longer available. Choose an active model credential on the agent and start a new session.",
	)

export const rejectedModelCredential = (usage?: ModelUsage) =>
	failedHarnessTurn(
		"model_credential_rejected",
		"The model provider rejected the credential. Choose an active credential on the Agent and start a new Session, or update the deployment’s provider key.",
		false,
		usage,
	)

export const nativeOperationId = (operationId: string): string => operationId.replace(":", "-")

export const failedDriver = (type: string, message: string): HarnessTurnDriver => ({
	submit: async () => {},
	settle: async () => failedHarnessTurn(type, message, true),
	abort: async () => true,
	alarm: async () => {},
})
