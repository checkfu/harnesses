import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import { makeHarnessSession } from "@checkfu/harnesses"
import { makeCloudflareNativeContainer } from "@checkfu/harnesses/cloudflare-container"
import { NATIVE_RELAY_ORIGIN } from "@checkfu/harnesses/native-protocol"
import * as Effect from "effect/Effect"
import { makeSessionEndpoint } from "./http.mjs"
import { replyOnlyPorts, sessionTurn } from "./reply-only.mjs"
import { answerReport, reportWorkspace } from "./sample-report.mjs"

export class Relay extends WorkerEntrypoint {
	async fetch(request) {
		if (new URL(request.url).origin !== NATIVE_RELAY_ORIGIN) {
			return new Response(null, { status: 403 })
		}
		return this.env.SESSIONS.getByName(this.ctx.props.session).relay(request)
	}
}

export class Session extends DurableObject {
	#reportEnabled = this.env.SESSION_REPORT_TOOL === "true"
	#native = makeCloudflareNativeContainer({
		container: this.ctx.container,
		image: this.ctx.container.images.harness,
		instance: "standard-2",
		storage: this.ctx.storage,
		egress: this.ctx.exports.Relay({ props: { session: this.ctx.id.name } }),
	})
	#session = Effect.runPromise(
		makeHarnessSession({
			harness: "codex",
			state: this.ctx,
			providerConfig: {
				env: this.env,
				baseUrlOverrides: { openai: this.env.OPENAI_BASE_URL },
			},
			nativeStep: this.#native.step,
			reattachNativeStep: this.#native.reattach,
			abortNativeStep: this.#native.abort,
			...replyOnlyPorts,
			...(this.#reportEnabled ? { workspace: reportWorkspace } : {}),
		}),
	)

	async reply(turn, text) {
		const session = await this.#session
		return Effect.runPromise(
			session.runTurn({
				...sessionTurn(turn, text, "openai", this.env.MODEL_ID),
				...(this.#reportEnabled
					? { builtins: { tools: { read: { policy: "always_ask" } } } }
					: { repliesOnly: true }),
			}),
		)
	}

	async answer(turn, toolUseId, allow) {
		if (!this.#reportEnabled) {
			return new Response("Approval not found.", { status: 404 })
		}
		return answerReport(this.#session, turn, toolUseId, allow)
	}

	async relay(request) {
		return (await this.#session).fetch(request)
	}

	async alarm(info) {
		await Effect.runPromise((await this.#session).alarm(info))
	}
}

export default makeSessionEndpoint((session, turn, toolUseId, allow) =>
	session.answer(turn, toolUseId, allow),
)
