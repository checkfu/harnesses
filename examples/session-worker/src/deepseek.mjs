import { createHarnessLifecycle } from "@checkfu/harnesses/lifecycle"
import { createStandaloneHostPolicy } from "@checkfu/harnesses/host-policy"
import { toolUseOf } from "@checkfu/harnesses/session-protocol"
import { Lifecycle } from "agents/lifecycle"
import { DurableObject } from "cloudflare:workers"
import { makeSessionEndpoint } from "./http.mjs"
import { replyOnlyPorts } from "./reply-only.mjs"
import { reportWorkspace } from "./sample-report.mjs"

const hostPolicy = createStandaloneHostPolicy()

export class Session extends DurableObject {
	#reportEnabled = this.env.SESSION_REPORT_TOOL === "true"
	#harness = createHarnessLifecycle({
		state: this.ctx,
		open: (state) => ({
			harness: "deepseek",
			state,
			providerConfig: {
				env: this.env,
				baseUrlOverrides: {
					openrouter: this.env.OPENROUTER_BASE_URL,
				},
			},
			deepSeek: {
				key: this.env.DEEPSEEK_API_KEY ?? null,
				baseUrl: this.env.DEEPSEEK_BASE_URL ?? null,
			},
			openRouter: {
				key: this.env.OPENROUTER_API_KEY ?? null,
				baseUrl: this.env.OPENROUTER_BASE_URL ?? null,
			},
			...replyOnlyPorts,
			usage: hostPolicy.usage,
			...(this.#reportEnabled ? { workspace: reportWorkspace } : {}),
		}),
		defaults: {
			provider: this.env.PROVIDER_ID ?? "deepseek",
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

	async alarm(info) {
		await this.#harness.alarm(info)
	}
}

export default makeSessionEndpoint((session, turn, toolUseId, allow) =>
	session.answer(turn, toolUseId, allow),
)
