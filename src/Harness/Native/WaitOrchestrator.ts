import * as Schema from "effect/Schema"
import type { WorkerObjectState } from "../../Protocol/Cloudflare.ts"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../../Protocol/SessionFields.ts"
import { truncateText } from "../../Protocol/TextBounds.ts"
import type { HarnessActionAnswer } from "../TurnContract.ts"
import { HarnessParkedCall } from "../TurnContract.ts"
import type { HarnessToolResult } from "../HarnessTools.ts"

const DEFAULT_WARM_WAIT_WINDOW_MS = 15_000
const DEFAULT_WAIT_TTL_MS = 24 * 60 * 60 * 1000

const WAIT_KEY_PREFIX = "native-wait:"
const waitStorageKey = (toolUseId: string) => `${WAIT_KEY_PREFIX}${toolUseId}`

const ReadyToolResult = Schema.Struct({
	text: Schema.String,
	isError: Schema.Boolean,
	images: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				data: Schema.String,
				mimeType: Schema.String,
			}),
		),
	),
})
export type ReadyToolResult = typeof ReadyToolResult.Type

export const NativeWaitRecord = Schema.Struct({
	operationId: Schema.String,
	toolUseId: Schema.String,
	action: HarnessParkedCall,
	state: Schema.Literals(["waiting_warm", "waiting_cold", "ready_for_resume", "delivered"]),
	createdAt: Schema.Int,
	expiresAt: Schema.optionalKey(Schema.Int),
	readyResult: Schema.optionalKey(ReadyToolResult),
})
export type NativeWaitRecord = typeof NativeWaitRecord.Type

type WaitStorage = {
	readonly kv: Pick<WorkerObjectState["storage"]["kv"], "get" | "put" | "delete">
	readonly list: WorkerObjectState["storage"]["list"]
	readonly sync: WorkerObjectState["storage"]["sync"]
}

export type WaitResolution =
	| { readonly mode: "warm"; readonly result: HarnessToolResult }
	| { readonly mode: "deferred"; readonly action: HarnessParkedCall }

export type AnswerDeliveryOutcome =
	| { readonly mode: "warm_delivered"; readonly toolUseId: string }
	| { readonly mode: "cold_resume"; readonly toolUseId: string; readonly result: HarnessToolResult }
	| { readonly mode: "already_delivered"; readonly toolUseId: string }
	| { readonly mode: "expired"; readonly toolUseId: string }
	| { readonly mode: "authority_revoked"; readonly toolUseId: string }
	| { readonly mode: "unknown"; readonly toolUseId: string }

export interface WaitOrchestratorOptions {
	readonly storage: WaitStorage
	readonly warmWindowMs?: number
	/** Maximum lifetime for an unanswered wait before late answers are refused without executing. */
	readonly waitTtlMs?: number
	readonly now?: () => number
	/** Optional authority re-check before executing an approved confirmation action. */
	readonly verifyAuthority?: (action: HarnessParkedCall) => Promise<boolean> | boolean
	/** Fired immediately when a Checkfu tool enters a wait so the DO can publish PauseTurn without delay. */
	readonly onPause: (action: HarnessParkedCall) => Promise<void> | void
	/**
	 * Executes an approved confirmation action inside the Durable Object exactly once.
	 * For `awaits: "result"` (custom tools) or denied confirmations, the answer itself supplies the tool result.
	 */
	readonly executeApproved: (
		action: HarnessParkedCall,
		signal: AbortSignal,
	) => Promise<HarnessToolResult>
}

const toReadyResult = (result: HarnessToolResult): ReadyToolResult => {
	const rawText = result.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
	const text = truncateText(rawText, MAX_TOOL_RESULT_TEXT_LENGTH)
	const images = result.content.flatMap((part) =>
		part.type === "image" ? [{ data: part.data, mimeType: part.mimeType }] : [],
	)
	return {
		text,
		isError: result.isError,
		...(images.length === 0 ? {} : { images }),
	}
}

const fromReadyResult = (ready: ReadyToolResult): HarnessToolResult => ({
	isError: ready.isError,
	content: [
		...(ready.text === "" && ready.images !== undefined && ready.images.length > 0
			? []
			: [{ type: "text" as const, text: ready.text }]),
		...(ready.images ?? []).map(({ data, mimeType }) => ({
			type: "image" as const,
			data,
			mimeType,
		})),
	],
})

export const makeWaitOrchestrator = (options: WaitOrchestratorOptions) => {
	const warmWindowMs = options.warmWindowMs ?? DEFAULT_WARM_WAIT_WINDOW_MS
	const waitTtlMs = options.waitTtlMs ?? DEFAULT_WAIT_TTL_MS
	const now = options.now ?? (() => Date.now())
	const { storage } = options
	const isExpired = (record: NativeWaitRecord): boolean =>
		record.expiresAt !== undefined && now() >= record.expiresAt

	interface WarmWaiter {
		readonly resolve: (result: HarnessToolResult) => void
		readonly reject: (reason: unknown) => void
		readonly signal: AbortSignal
	}

	const warmWaiters = new Map<string, WarmWaiter>()

	const readRecord = (toolUseId: string): NativeWaitRecord | undefined =>
		storage.kv.get<NativeWaitRecord>(waitStorageKey(toolUseId))

	const writeRecord = async (record: NativeWaitRecord): Promise<void> => {
		storage.kv.put(waitStorageKey(record.toolUseId), record)
		await storage.sync()
	}

	const materializeAnswer = async (
		action: HarnessParkedCall,
		answer: typeof HarnessActionAnswer.Type,
		signal: AbortSignal,
	): Promise<HarnessToolResult> => {
		if (answer.type === "confirmation") {
			if (!answer.allow) {
				return {
					isError: true,
					content: [{ type: "text", text: answer.deny_message || "Tool call was denied." }],
				}
			}
			return await options.executeApproved(action, signal)
		}
		return {
			isError: answer.is_error,
			content: [
				...(answer.text === "" && answer.images !== undefined && answer.images.length > 0
					? []
					: [{ type: "text" as const, text: answer.text }]),
				...(answer.images ?? []).map(({ data, media_type }) => ({
					type: "image" as const,
					data,
					mimeType: media_type,
				})),
			],
		}
	}

	return {
		parkAndWait: async (
			operationId: string,
			action: HarnessParkedCall,
			signal: AbortSignal,
		): Promise<WaitResolution> => {
			const existing = readRecord(action.tool_use_id)
			if (existing?.state === "ready_for_resume" && existing.readyResult !== undefined) {
				const result = fromReadyResult(existing.readyResult)
				await writeRecord({ ...existing, state: "delivered" })
				return { mode: "warm", result }
			}
			if (existing?.state === "delivered" && existing.readyResult !== undefined) {
				return { mode: "warm", result: fromReadyResult(existing.readyResult) }
			}
			if (existing !== undefined && isExpired(existing)) {
				return { mode: "deferred", action }
			}

			const createdAt = now()
			const record: NativeWaitRecord = {
				operationId,
				toolUseId: action.tool_use_id,
				action,
				state: warmWindowMs > 0 ? "waiting_warm" : "waiting_cold",
				createdAt,
				...(waitTtlMs > 0 ? { expiresAt: createdAt + waitTtlMs } : {}),
			}
			await writeRecord(record)

			if (warmWindowMs <= 0 || signal.aborted) {
				if (record.state !== "waiting_cold") {
					await writeRecord({ ...record, state: "waiting_cold" })
				}
				await options.onPause(action)
				return { mode: "deferred", action }
			}

			let resolveWarm!: (resolution: WaitResolution) => void
			let rejectWarm!: (reason: unknown) => void
			const waitPromise = new Promise<WaitResolution>((resolve, reject) => {
				resolveWarm = resolve
				rejectWarm = reject
			})

			let settled = false
			const finish = (resolution: WaitResolution) => {
				if (settled) {
					return
				}
				settled = true
				clearTimeout(timer)
				signal.removeEventListener("abort", onAbort)
				warmWaiters.delete(action.tool_use_id)
				resolveWarm(resolution)
			}
			const fail = (reason: unknown) => {
				if (settled) {
					return
				}
				settled = true
				clearTimeout(timer)
				signal.removeEventListener("abort", onAbort)
				warmWaiters.delete(action.tool_use_id)
				rejectWarm(reason)
			}
			const onAbort = () => {
				fail(signal.reason ?? new DOMException("Wait aborted", "AbortError"))
			}
			const timer = setTimeout(() => {
				const latest = readRecord(action.tool_use_id)
				if (latest?.state === "waiting_warm") {
					void writeRecord({ ...latest, state: "waiting_cold" }).finally(() => {
						finish({ mode: "deferred", action })
					})
					return
				}
				finish({ mode: "deferred", action })
			}, warmWindowMs)

			signal.addEventListener("abort", onAbort, { once: true })
			warmWaiters.set(action.tool_use_id, {
				signal,
				resolve: (result) => finish({ mode: "warm", result }),
				reject: fail,
			})

			// Emit PauseTurn immediately AFTER registering the warm waiter so even an instant reply resolves inline.
			try {
				await options.onPause(action)
			} catch (error) {
				fail(error)
				throw error
			}

			return await waitPromise
		},

		deliverAnswer: async (
			toolUseId: string,
			answer: typeof HarnessActionAnswer.Type,
			signal: AbortSignal = new AbortController().signal,
		): Promise<AnswerDeliveryOutcome> => {
			const record = readRecord(toolUseId)
			if (record === undefined) {
				return { mode: "unknown", toolUseId }
			}
			if (record.state === "delivered") {
				return { mode: "already_delivered", toolUseId }
			}
			if (record.state === "ready_for_resume" && record.readyResult !== undefined) {
				return {
					mode: "cold_resume",
					toolUseId,
					result: fromReadyResult(record.readyResult),
				}
			}

			const waiter = warmWaiters.get(toolUseId)
			if (isExpired(record)) {
				waiter?.reject(new DOMException("Wait expired", "AbortError"))
				return { mode: "expired", toolUseId }
			}
			if (
				answer.type === "confirmation" &&
				answer.allow &&
				options.verifyAuthority !== undefined &&
				!(await options.verifyAuthority(record.action))
			) {
				waiter?.reject(new DOMException("Tool authority revoked", "AbortError"))
				return { mode: "authority_revoked", toolUseId }
			}
			const effectiveSignal =
				waiter === undefined ? signal : AbortSignal.any([signal, waiter.signal])
			const result = await materializeAnswer(record.action, answer, effectiveSignal)
			const readyResult = toReadyResult(result)
			const boundedResult = fromReadyResult(readyResult)

			if (waiter !== undefined && !waiter.signal.aborted) {
				await writeRecord({
					...record,
					state: "delivered",
					readyResult,
				})
				waiter.resolve(boundedResult)
				return { mode: "warm_delivered", toolUseId }
			}

			await writeRecord({
				...record,
				state: "ready_for_resume",
				readyResult,
			})
			return { mode: "cold_resume", toolUseId, result: boundedResult }
		},

		takeReadyResults: async (
			operationId: string,
		): Promise<
			ReadonlyArray<{ readonly action: HarnessParkedCall; readonly result: HarnessToolResult }>
		> => {
			const entries = await storage.list<NativeWaitRecord>({ prefix: WAIT_KEY_PREFIX })
			const ready: Array<{
				readonly action: HarnessParkedCall
				readonly result: HarnessToolResult
			}> = []
			for (const record of entries.values()) {
				if (
					record.operationId === operationId &&
					record.state === "ready_for_resume" &&
					record.readyResult !== undefined
				) {
					ready.push({
						action: record.action,
						result: fromReadyResult(record.readyResult),
					})
				}
			}
			return ready
		},

		markDelivered: async (toolUseId: string): Promise<void> => {
			const record = readRecord(toolUseId)
			if (record === undefined || record.state === "delivered") {
				return
			}
			await writeRecord({ ...record, state: "delivered" })
		},

		cancelOperation: async (operationId: string): Promise<void> => {
			const entries = await storage.list<NativeWaitRecord>({ prefix: WAIT_KEY_PREFIX })
			for (const [key, record] of entries) {
				if (record.operationId !== operationId) {
					continue
				}
				const waiter = warmWaiters.get(record.toolUseId)
				if (waiter !== undefined) {
					waiter.reject(new DOMException("Turn cancelled", "AbortError"))
				}
				storage.kv.delete(key)
			}
			await storage.sync()
		},

		getRecord: readRecord,
	}
}
