import { DurableObject } from "cloudflare:workers"
import { makeHarnessSession } from "@checkfu/harnesses"
import {
	isCustomHarnessToken,
	parseCustomHarnessEndpoint,
} from "@checkfu/harnesses/custom-harness/endpoint"
import * as Effect from "effect/Effect"
import { makeSessionEndpoint } from "./http.mjs"
import { replyOnlyPorts, sessionTurn } from "./reply-only.mjs"
import { answerReport, reportWorkspace } from "./sample-report.mjs"

const customOptions = (env) => {
	const endpoint = parseCustomHarnessEndpoint(env.HARNESS_ENDPOINT ?? "")
	const token = env.HARNESS_TOKEN ?? ""
	return endpoint !== null && isCustomHarnessToken(token) ? { endpoint, token, protocol: 2 } : null
}

export class Session extends DurableObject {
	#session = this.#openSession()

	#openSession() {
		const custom = customOptions(this.env)
		return custom === null
			? null
			: Effect.runPromise(
					makeHarnessSession({
						harness: "custom",
						state: this.ctx,
						providerConfig: { env: {} },
						...replyOnlyPorts,
						workspace: reportWorkspace,
						custom,
					}),
				)
	}

	async reply(turn, text) {
		const session = await this.#session
		if (session === null) {
			throw new Error("The custom harness is not configured.")
		}
		return Effect.runPromise(
			session.runTurn({
				...sessionTurn(turn, text, "custom", this.env.MODEL_ID),
				builtins: { tools: { read: { policy: "always_ask" } } },
			}),
		)
	}

	async answer(turn, toolUseId, allow) {
		if (this.#session === null) {
			return new Response("Approval not found.", { status: 404 })
		}
		return answerReport(this.#session, turn, toolUseId, allow)
	}

	async alarm(info) {
		const session = await this.#session
		if (session !== null) {
			await Effect.runPromise(session.alarm(info))
		}
	}
}

export default makeSessionEndpoint(
	(session, turn, toolUseId, allow) => session.answer(turn, toolUseId, allow),
	(env) => customOptions(env) !== null,
)
