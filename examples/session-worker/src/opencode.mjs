import { makeHarnessSession } from "@checkfu/harnesses"
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import sessionEndpoint from "./http.mjs"
import { replyOnlyPorts, sessionTurn } from "./reply-only.mjs"

export class Session extends DurableObject {
	#session = Effect.runPromise(
		makeHarnessSession({
			harness: "opencode",
			state: this.ctx,
			providerConfig: { env: this.env },
			...replyOnlyPorts,
		}),
	)

	async reply(turn, text) {
		const session = await this.#session
		return Effect.runPromise(
			session.runTurn({
				...sessionTurn(turn, text, "anthropic", this.env.MODEL_ID),
				repliesOnly: true,
			}),
		)
	}

	async alarm(info) {
		await Effect.runPromise((await this.#session).alarm(info))
	}
}

export default sessionEndpoint
