import { DurableObject } from "cloudflare:workers"
import { makeHarnessSession } from "@checkfu/harnesses"
import * as Effect from "effect/Effect"
import { makeSessionEndpoint } from "./http.mjs"
import { replyOnlyPorts, sessionTurn } from "./reply-only.mjs"
import { answerReport, reportWorkspace } from "./sample-report.mjs"

export class Session extends DurableObject {
	#session = Effect.runPromise(
		makeHarnessSession({
			harness: "custom",
			state: this.ctx,
			providerConfig: { env: {} },
			...replyOnlyPorts,
			workspace: reportWorkspace,
			custom: { endpoint: this.env.HARNESS_ENDPOINT, token: this.env.HARNESS_TOKEN, protocol: 2 },
		}),
	)

	async reply(turn, text) {
		const session = await this.#session
		return Effect.runPromise(
			session.runTurn({
				...sessionTurn(turn, text, "custom", this.env.MODEL_ID),
				builtins: { tools: { read: { policy: "always_ask" } } },
			}),
		)
	}

	async answer(turn, toolUseId, allow) {
		return answerReport(this.#session, turn, toolUseId, allow)
	}

	async alarm(info) {
		await Effect.runPromise((await this.#session).alarm(info))
	}
}

export default makeSessionEndpoint((session, turn, toolUseId, allow) =>
	session.answer(turn, toolUseId, allow),
)
