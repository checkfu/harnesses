import type { AlarmInvocationInfo } from "@cloudflare/workers-types"
import * as Effect from "effect/Effect"
import type * as Stream from "effect/Stream"
import type { ModelUsage } from "../Protocol/SessionFields.ts"
import type { PiSessionOptions } from "../Pi/Session.ts"
import { makePiSession } from "../Pi/Session.ts"
import type { AlternateSessionOptions } from "./AlternateSession.ts"
import { makeAlternateSession } from "./AlternateSession.ts"
import type { AlternateHarness } from "./HarnessTurn.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"
import type {
	HarnessActionAnswer,
	HarnessAnswerRefused,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "./TurnContract.ts"
import type { PreviewPacket } from "./TurnPreviews.ts"

export interface HarnessSession {
	readonly watchPreviews: (session: string) => Stream.Stream<PreviewPacket>
	readonly runTurn: (request: HarnessTurnRequest) => Effect.Effect<HarnessTurnOutcome>
	readonly recoverTurn: (
		operation: string,
		segment?: number,
	) => Effect.Effect<HarnessTurnOutcome | null>
	readonly abortTurn: (operation: string) => Effect.Effect<boolean>
	readonly closeUnsubmittedTurn: (operation: string) => Effect.Effect<boolean>
	readonly pauseUsage: (
		operation: string,
		pause: string,
		segment?: number,
	) => Effect.Effect<ModelUsage>
	readonly answerCall: (
		toolUseId: string,
		answer: typeof HarnessActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone", HarnessAnswerRefused>
	readonly alarm: (info?: AlarmInvocationInfo) => Effect.Effect<void>
}

export interface RelayHarnessSession extends HarnessSession {
	readonly fetch: (request: Request) => Promise<Response>
}

export type HarnessSessionOptions =
	| (PiSessionOptions & { readonly harness: "pi" })
	| (AlternateSessionOptions & { readonly harness: AlternateHarness })

/**
 * Pin a named SQLite Durable Object to the harness selected by your application.
 * Alternate harnesses also pin their provider, model, and credential on first admission.
 * Start a new runtime generation when that binding changes.
 */
export const makeHarnessSession = (
	options: HarnessSessionOptions,
): Effect.Effect<RelayHarnessSession> =>
	options.harness === "pi"
		? Effect.map(makePiSession(options), (session) => ({
				...session,
				fetch: () => Promise.resolve(new Response(null, { status: 404 })),
			}))
		: Effect.map(makeAlternateSession(options), (session) => ({
				...session,
				runTurn: (request) =>
					request.harness === undefined || request.harness === options.harness
						? session.runTurn({ ...request, harness: options.harness })
						: Effect.succeed(
								failedHarnessTurn(
									"harness_mismatch",
									"This session uses a different harness.",
									true,
								),
							),
			}))
