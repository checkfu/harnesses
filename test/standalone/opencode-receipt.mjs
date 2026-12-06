import { DurableObject } from "cloudflare:workers"
import { makeHarnessSession } from "@checkfu/harnesses"
import { emptyTokenCounts } from "@checkfu/harnesses/usage"
import * as Effect from "effect/Effect"
import { Lifecycle, LifecycleCapability } from "agents/lifecycle"
import { ROOT_SESSION } from "agents/harness/opencode"

const receiptCases = ["cold", "warm", "idle-close", "cold-catalog", "persistent-catalog"]
export const receiptPath = "/opencode-receipt/"
const recoveryJob = "checkfu-opencode-receipt-recovery"
const wakeJob = "opencode-wake:" + ROOT_SESSION

/** @typedef {import("@checkfu/harnesses").HarnessTurnRequest} HarnessTurnRequest */
/** @typedef {import("@checkfu/harnesses/usage").SettleUsageInput} SettleUsageInput */

const receiptKey = "checkfu/opencode/pending-model-receipt"
/** @type {HarnessTurnRequest} */
const request = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	provider: "anthropic",
	modelId: "claude-sonnet-5-5",
	system: null,
	text: "Previously interrupted turn.",
	unpublishedOperationIds: [],
	mcp: { servers: [], networking: null },
}

class PriorOpenCodeJobs extends LifecycleCapability {
	constructor() {
		super("opencode-harness")
	}

	async closeWhenIdle() {
		await this.lifecycle.jobs.push({
			id: "opencode-close",
			fn: "close",
			time: Date.now(),
			singleflight: true,
		})
	}

	async wakeSession() {
		await this.lifecycle.jobs.push({
			id: wakeJob,
			fn: "wake",
			payload: { session: ROOT_SESSION },
			time: Date.now() - 1000,
			singleflight: true,
			recoveryLoop: true,
		})
	}
}

export class OpenCodeReceiptProbe extends DurableObject {
	#storage = this.ctx.storage
	/** @type {Array<{ receipt: SettleUsageInput, fromJob: boolean }>} */
	#settlements = []
	/** @type {Array<string>} */
	#errors = []
	#modelStarts = 0
	#providerDispatches = 0
	#toolDiscoveries = 0
	#catalogBeforeSettlement = false
	#alarms = 0

	#catalogOutage() {
		const mode = this.#storage.kv.get("fixture-case")
		return mode === "cold-catalog" || mode === "persistent-catalog"
	}

	#jobs() {
		return Array.from(this.#storage.sql.exec("SELECT id, running FROM cf_agents_jobs"))
	}

	#session = Effect.runPromise(makeHarnessSession({
		harness: "opencode",
		state: this.ctx,
		providerConfig: {
			env: { ANTHROPIC_API_KEY: "fixture" },
			managedProviderFetch: () => async () => {
				this.#providerDispatches++
				throw new Error("The receipt alarm dispatched to the model provider.")
			},
		},
		usage: {
			begin: async () => {
				this.#modelStarts++
				throw new Error("The receipt alarm attempted another model request.")
			},
			settle: async (receipt) => {
				const fromJob = this.#jobs().some(({ id, running }) => id === recoveryJob && running === 1)
				this.#settlements.push({ receipt, fromJob })
				if (!fromJob) throw new Error("The ledger is unavailable outside its scheduled retry.")
			},
		},
		workspace: () => ({
			declarations: async () => [],
			enter: async () => {
				throw new Error("A cancelled turn opened the workspace.")
			},
			call: async () => {
				throw new Error("A cancelled turn dispatched a tool.")
			},
			saveToolResultFiles: async () => false,
		}),
		createMcp: () => ({
			publish: () => true,
			discover: async () => {
				this.#toolDiscoveries++
				this.#catalogBeforeSettlement ||= this.#storage.kv.get(receiptKey) !== undefined
				if (
					this.#storage.kv.get("fixture-case") === "cold-catalog" &&
					this.#toolDiscoveries > 1
				) {
					return
				}
				throw new Error("The tool catalog is unavailable.")
			},
			managedTools: () => [],
			mcpErrors: () => [],
		}),
	}))

	/** @override @param {Request} incoming */
	async fetch(incoming) {
		if (incoming.method === "POST") {
			const mode = new URL(incoming.url).pathname.slice(receiptPath.length)
			if (!receiptCases.includes(mode)) return new Response(null, { status: 404 })
			return Response.json(await this.#prepare(mode))
		}
		return Response.json({
			alarms: this.#alarms,
			catalogBeforeSettlement: this.#catalogBeforeSettlement,
			nextAlarm: await this.#storage.getAlarm(),
			errors: this.#errors,
			jobs: this.#jobs().map(({ id }) => id),
			modelStarts: this.#modelStarts,
			providerDispatches: this.#providerDispatches,
			pending: this.#storage.kv.get(receiptKey) !== undefined,
			settlements: this.#settlements,
			toolDiscoveries: this.#toolDiscoveries,
		})
	}

	/** @param {string} mode */
	async #prepare(mode) {
		const { operationId } = request
		this.#storage.kv.put("fixture-case", mode)
		this.#storage.kv.put("checkfu-session-harness", "opencode")
		this.#storage.kv.put("harness-last-operation", operationId)
		this.#storage.kv.put("harness-operation:" + operationId, request)
		this.#storage.kv.put("harness-outcome:" + operationId, { ok: false, error: { _tag: "TurnInterrupted" } })
		this.#storage.kv.put("checkfu/opencode/active-operation", operationId)
		const cancelled = !this.#catalogOutage()
		this.#storage.kv.put("checkfu/opencode/segment:" + operationId, {
			status: cancelled ? "cancelled" : "running",
			number: 1,
		})
		if (cancelled) {
			this.#storage.sql.exec("CREATE TABLE IF NOT EXISTS checkfu_cancelled_ops (operation_id TEXT PRIMARY KEY)")
			this.#storage.sql.exec("INSERT INTO checkfu_cancelled_ops (operation_id) VALUES (?)", operationId)
		}
		if (mode === "warm" || mode === "idle-close") {
			await Effect.runPromise((await this.#session).alarm())
		}

		const session = this.ctx.id.name
		if (session === undefined) throw new Error("The receipt fixture requires a named object.")
		/** @type {SettleUsageInput} */
		const receipt = {
			session_id: session,
			request_id: "00000000-0000-4000-8000-000000000001",
			usage_known: false,
			...emptyTokenCounts,
			cost: { type: "unknown", micro_usd: null },
		}

		if (mode !== "idle-close") this.#storage.kv.put(receiptKey, receipt)
		const prior = new PriorOpenCodeJobs()
		new Lifecycle(this).use(prior)
		if (this.#catalogOutage()) await prior.wakeSession()
		await prior.closeWhenIdle()
		return receipt
	}

	/** @override */
	async alarm() {
		this.#alarms++
		try {
			await Effect.runPromise((await this.#session).alarm())
		} catch (error) {
			// Disable platform retries. The receipt job must arrange its own wake.
			this.#errors.push(String(error))
		}
	}
}
