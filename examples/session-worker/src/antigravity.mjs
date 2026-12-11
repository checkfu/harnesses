import { makeCloudflareNativeContainer } from "@checkfu/harnesses/cloudflare-container"
import { createStandaloneHostPolicy } from "@checkfu/harnesses/host-policy"
import { createHarnessLifecycle } from "@checkfu/harnesses/lifecycle"
import { toolUseOf } from "@checkfu/harnesses/session-protocol"
import { Lifecycle } from "agents/lifecycle"
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import { makeSessionEndpoint } from "./http.mjs"
import { replyOnlyPorts } from "./reply-only.mjs"
import { reportWorkspace } from "./sample-report.mjs"

const hostPolicy = createStandaloneHostPolicy()

export class Relay extends WorkerEntrypoint {
	async fetch(request) {
		if (new URL(request.url).origin !== hostPolicy.conventions.relayOrigin) {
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
	#harness = createHarnessLifecycle({
		state: this.ctx,
		open: (state) => ({
			harness: "antigravity",
			state,
			providerConfig: {
				env: this.env,
				baseUrlOverrides: { openrouter: this.env.OPENROUTER_BASE_URL },
			},
			openRouter: {
				key: this.env.OPENROUTER_API_KEY ?? null,
				baseUrl: this.env.OPENROUTER_BASE_URL ?? null,
			},
			nativeStep: this.#native.step,
			reattachNativeStep: this.#native.reattach,
			...replyOnlyPorts,
			usage: hostPolicy.usage,
			...(this.#reportEnabled ? { workspace: reportWorkspace } : {}),
		}),
		defaults: {
			provider: "openrouter",
			modelId: this.env.MODEL_ID,
			...(this.#reportEnabled
				? { builtins: { tools: { read: { policy: "always_ask" } } } }
				: { repliesOnly: true }),
		},
	})

	lifecycle = Lifecycle.install(this).use(this.#harness)

	async reply(turn, text) {
		const { operationId } = await this.#harness.submit(text, { turn })
		return this.#harness.wait(operationId)
	}

	async answer(turn, toolUseId, allow) {
		if (!this.#reportEnabled || toolUseOf(toolUseId)?.turn !== turn) {
			return new Response("Approval not found.", { status: 404 })
		}
		const status = await this.#harness.answer(toolUseId, {
			type: "confirmation",
			allow,
			deny_message: allow ? "" : "The owner declined to read the report.",
		})
		return status === "delivered"
			? Response.json({ status })
			: new Response("Approval is no longer pending.", { status: 409 })
	}

	async relay(request) {
		return this.#harness.fetch(request)
	}

	async alarm(info) {
		await this.#harness.alarm(info)
	}
}

export default makeSessionEndpoint((session, turn, toolUseId, allow) =>
	session.answer(turn, toolUseId, allow),
)
