import * as Schema from "effect/Schema"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { emptyTokenCounts } from "../Protocol/Usage.ts"
import { settleModelUsageInput } from "../Protocol/UsageRpc.ts"
import type {
	BeginUsageInput,
	ModelUsageRecorder,
	SettleUsageInput,
} from "../Pi/ModelUsageCalls.ts"
import { makeModelReceiptCheckpoint } from "./ModelReceiptCheckpoint.ts"
import type { ModelReceiptStorage } from "./ModelReceiptCheckpoint.ts"

export const SUBAGENT_RECEIPT_PREFIX = "subagent-receipt:"
export const SubagentUsageReceipt = Schema.Struct(settleModelUsageInput)

export type KeyedModelReceiptStorage = ModelReceiptStorage & {
	readonly kv: ModelReceiptStorage["kv"] & {
		readonly list?: WorkerObjectState["storage"]["kv"]["list"]
	}
}

export const cancelledRequest = {
	usage_known: true,
	...emptyTokenCounts,
	cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
} as const

export const unknownRequest = {
	usage_known: false,
	...emptyTokenCounts,
	cost: { type: "unknown", micro_usd: null },
} as const

export type ProviderUsageRecorder = ModelUsageRecorder & {
	readonly beforeDispatch?: (
		session: SettleUsageInput["session_id"],
		request: string,
	) => Promise<void>
}

export const makeProviderUsageReceipts = (
	storage: ModelReceiptStorage,
	key: string,
	record: ModelUsageRecorder,
) => {
	const journal = makeModelReceiptCheckpoint(storage, key, record)
	let owner: string | undefined
	const recover = async () => {
		if (owner === undefined) {
			await journal.recover()
		}
	}
	const requireOwner = (request: string) => {
		if (owner !== request) {
			throw new Error("The model request no longer owns its receipt.")
		}
	}
	return {
		recover,
		begin: async (input: BeginUsageInput, assertActive?: () => void) => {
			await recover()
			if (owner !== undefined) {
				throw new Error("A model request is still active.")
			}
			assertActive?.()
			owner = input.request_id
			try {
				await journal.checkpoint({
					session_id: input.session_id,
					request_id: input.request_id,
					...cancelledRequest,
					close_unadmitted: true,
				})
				assertActive?.()
				await record.begin(input)
			} catch (error) {
				owner = undefined
				throw error
			}
		},
		beforeDispatch: async (session_id: SettleUsageInput["session_id"], request_id: string) => {
			requireOwner(request_id)
			await journal.checkpoint({ session_id, request_id, ...unknownRequest })
		},
		settle: async (receipt: SettleUsageInput) => {
			requireOwner(receipt.request_id)
			try {
				await journal.settle(receipt)
			} finally {
				owner = undefined
			}
		},
	}
}

/**
 * Concurrent-safe receipt journal keyed by `request_id` under `prefix`.
 * Multiple parallel subagent model calls (and concurrent parent + child requests)
 * checkpoint independently without colliding on a single active slot, and DO
 * recovery sweeps any orphaned entries not currently live in this isolate.
 */
export const makeKeyedProviderUsageReceipts = (
	storage: KeyedModelReceiptStorage,
	prefix: string,
	record: ModelUsageRecorder,
) => {
	const active = new Set<string>()
	const recovering = new Map<string, Promise<void>>()
	const keyOf = (requestId: string) => `${prefix}${requestId}`
	const checkpoint = async (receipt: SettleUsageInput) => {
		const key = keyOf(receipt.request_id)
		const existing = storage.kv.get<SettleUsageInput>(key)
		if (existing !== undefined && existing.request_id !== receipt.request_id) {
			throw new Error("A model request receipt is awaiting settlement.")
		}
		storage.kv.put(key, receipt)
		await storage.sync()
	}
	const acknowledge = async (receipt: SettleUsageInput) => {
		const key = keyOf(receipt.request_id)
		await record.settle(receipt)
		if (storage.kv.get<SettleUsageInput>(key)?.request_id === receipt.request_id) {
			storage.kv.delete(key)
		}
	}
	const recover = async () => {
		if (typeof storage.kv.list !== "function") {
			return
		}
		const pending: Array<Promise<void>> = []
		for (const [, receipt] of storage.kv.list<SettleUsageInput>({ prefix })) {
			if (receipt === undefined || active.has(receipt.request_id)) {
				continue
			}
			let task = recovering.get(receipt.request_id)
			if (task === undefined) {
				task = acknowledge(receipt).finally(() => {
					recovering.delete(receipt.request_id)
				})
				recovering.set(receipt.request_id, task)
			}
			pending.push(task)
		}
		if (pending.length > 0) {
			await Promise.all(pending)
		}
	}
	const requireActive = (requestId: string) => {
		if (!active.has(requestId)) {
			throw new Error("The model request no longer owns its receipt.")
		}
	}
	return {
		recover,
		begin: async (input: BeginUsageInput, assertActive?: () => void) => {
			await recover()
			if (active.has(input.request_id)) {
				throw new Error("A model request is still active.")
			}
			assertActive?.()
			if (storage.kv.get<SettleUsageInput>(keyOf(input.request_id)) !== undefined) {
				throw new Error("A model request receipt is awaiting settlement.")
			}
			active.add(input.request_id)
			try {
				await checkpoint({
					session_id: input.session_id,
					request_id: input.request_id,
					...cancelledRequest,
					close_unadmitted: true,
				})
				assertActive?.()
				await record.begin(input)
			} catch (error) {
				active.delete(input.request_id)
				throw error
			}
		},
		beforeDispatch: async (session_id: SettleUsageInput["session_id"], request_id: string) => {
			requireActive(request_id)
			await checkpoint({ session_id, request_id, ...unknownRequest })
		},
		settle: async (receipt: SettleUsageInput) => {
			requireActive(receipt.request_id)
			try {
				await checkpoint(receipt)
				await acknowledge(receipt)
			} finally {
				active.delete(receipt.request_id)
			}
		},
	}
}
