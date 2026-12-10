import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import sessionEndpoint from "./http.mjs"

export class Session extends DurableObject {
	#runtime = Promise.all([import("@checkfu/harnesses"), import("./reply-only.mjs")]).then(
		async ([{ makeHarnessSession }, { replyOnlyPorts, sessionTurn }]) => ({
			sessionTurn,
			session: await Effect.runPromise(
				makeHarnessSession({
					harness: "opencode",
					state: this.ctx,
					providerConfig: { env: this.env },
					...replyOnlyPorts,
				}),
			),
		}),
	)

	async reply(turn, text) {
		const { session, sessionTurn } = await this.#runtime
		return Effect.runPromise(
			session.runTurn({
				...sessionTurn(turn, text, "anthropic", this.env.MODEL_ID),
				repliesOnly: true,
			}),
		)
	}

	async alarm(info) {
		await Effect.runPromise((await this.#runtime).session.alarm(info))
	}
}

export default sessionEndpoint
