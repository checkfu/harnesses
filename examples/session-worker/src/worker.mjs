import { DurableObject } from "cloudflare:workers"
import { makePiSession } from "@checkfu/harnesses/pi"
import { staticPiProviderRuntime } from "@checkfu/harnesses/provider-runtime"
import * as Effect from "effect/Effect"
import sessionEndpoint from "./http.mjs"
import { replyOnlyPorts, sessionTurn } from "./reply-only.mjs"

export class Session extends DurableObject {
	#session = Effect.runPromise(
		makePiSession({
			state: this.ctx,
			providers: staticPiProviderRuntime({ env: this.env }),
			...replyOnlyPorts,
			codeMode: () => {
				throw new Error("This starter only runs reply turns.")
			},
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
