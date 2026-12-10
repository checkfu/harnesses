import { createProviderModels } from "@checkfu/harnesses/provider-runtime"
import { createRegistry, Harness } from "@earendil-works/pi-durable"
import { PiHarness } from "agents/harness/pi"
import { Lifecycle } from "agents/lifecycle"
import { DurableObject } from "cloudflare:workers"
import sessionEndpoint from "./http.mjs"

export class Session extends DurableObject {
	#models = createProviderModels({ env: this.env })
	#registry = createRegistry()
	#harness = new PiHarness({
		harness: ({ storage, context, instrument }) =>
			Harness.open(
				storage,
				instrument({ models: this.#models, registry: this.#registry }),
				context,
			),
		defaults: { model: this.#models.getModel("anthropic", this.env.MODEL_ID) },
	})

	lifecycle = Lifecycle.install(this).use(this.#harness)

	async reply(turn, text) {
		const session = this.#harness.session()
		const { operationId } = await session.submit(text, { operationId: `turn:${turn}` })
		return session.wait(operationId)
	}
}

export default sessionEndpoint
