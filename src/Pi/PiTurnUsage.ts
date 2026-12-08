import type { ModelUsage } from "../Protocol/SessionFields.ts"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { ROOT_CONVERSATION_ID, UsageDoc } from "@earendil-works/pi-durable"
import type { ConversationId, Cursor, Harness, Tx } from "@earendil-works/pi-durable"
import {
	ACTIVE_USAGE_DOC_VERSION,
	ActiveUsage,
	ActiveUsageState,
	CHECKFU_PI_DOCS,
	OperationTurn,
	PausedUsage,
	SETTLED_USAGE_DOC_VERSION,
	SettledUsage,
	SettledUsageState,
} from "./PiDocRegistry.ts"
import type { CheckfuPiDocSpec, UsageCounters } from "./PiDocRegistry.ts"

export {
	ACTIVE_USAGE_DOC_VERSION,
	ActiveUsage,
	ActiveUsageState,
	CHECKFU_PI_DOCS,
	type CheckfuPiDocSpec,
	SETTLED_USAGE_DOC_VERSION,
	SettledUsage,
	SettledUsageState,
}

const buildModelUsage = (counts: UsageCounters): ModelUsage => ({
	input_tokens: counts.input_tokens,
	output_tokens: counts.output_tokens,
	...(counts.cache_read_input_tokens > 0
		? { cache_read_input_tokens: counts.cache_read_input_tokens }
		: {}),
	...(counts.cache_creation_input_tokens > 0
		? {
				cache_creation_input_tokens: counts.cache_creation_input_tokens,
				cache_creation: {
					ephemeral_5m_input_tokens: counts.cache_creation_5m_input_tokens,
					ephemeral_1h_input_tokens: counts.cache_creation_1h_input_tokens,
				},
			}
		: {}),
})

const copyModelUsage = (usage: ModelUsage): ModelUsage => ({
	input_tokens: usage.input_tokens,
	output_tokens: usage.output_tokens,
	...(usage.cache_read_input_tokens === undefined
		? {}
		: { cache_read_input_tokens: usage.cache_read_input_tokens }),
	...(usage.cache_creation_input_tokens === undefined
		? {}
		: { cache_creation_input_tokens: usage.cache_creation_input_tokens }),
	...(usage.cache_creation === undefined
		? {}
		: {
				cache_creation: {
					ephemeral_5m_input_tokens: usage.cache_creation.ephemeral_5m_input_tokens,
					ephemeral_1h_input_tokens: usage.cache_creation.ephemeral_1h_input_tokens,
				},
			}),
})

const SUBAGENT_PAGE = 64

/**
 * The root conversation and the subagents spawned by `operation`'s input: they are the newest children of the root,
 * created after the input's entry, so the scan stops at the first older one.
 */
const spendingConversations = async (
	tx: Tx,
	operation: string | null,
): Promise<Array<ConversationId>> => {
	const ids = [ROOT_CONVERSATION_ID]
	const scan = (cursor?: Cursor) =>
		tx.scanConversations(
			{ ownerConversationId: ROOT_CONVERSATION_ID, order: "descending" },
			SUBAGENT_PAGE,
			cursor,
		)
	let page = await scan()
	if (page.items.length === 0 || operation === null) {
		return ids
	}
	const input = await tx.submissionByRequest(ROOT_CONVERSATION_ID, operation)
	if (input?.type !== "input" || input.entry === undefined) {
		return ids
	}
	while (true) {
		for (const { id } of page.items) {
			if (id <= input.entry) {
				return ids
			}
			ids.push(id)
		}
		if (page.next === undefined) {
			return ids
		}
		page = await scan(page.next)
	}
}

/** The root's spend so far plus what this operation's subagents spent. */
const totalUsage = async (tx: Tx, operation: string | null): Promise<UsageCounters> => {
	const ledgers = []
	for (const id of await spendingConversations(tx, operation)) {
		ledgers.push(await tx.doc(UsageDoc, id))
	}
	let input_tokens = 0
	let output_tokens = 0
	let cache_read_input_tokens = 0
	let cache_creation_input_tokens = 0
	let cache_creation_5m_input_tokens = 0
	let cache_creation_1h_input_tokens = 0
	for (const usage of ledgers.flatMap((ledger) => Object.values(ledger.models))) {
		input_tokens += usage.input
		output_tokens += usage.output
		cache_read_input_tokens += usage.cacheRead
		cache_creation_input_tokens += usage.cacheWrite
		const write1h = Math.max(0, Math.min(usage.cacheWrite, usage.cacheWrite1h ?? 0))
		cache_creation_1h_input_tokens += write1h
		cache_creation_5m_input_tokens += usage.cacheWrite - write1h
	}
	return {
		input_tokens,
		output_tokens,
		cache_read_input_tokens,
		cache_creation_input_tokens,
		cache_creation_5m_input_tokens,
		cache_creation_1h_input_tokens,
	}
}

const usageSince = (start: UsageCounters, end: UsageCounters): ModelUsage =>
	buildModelUsage({
		input_tokens: Math.max(0, end.input_tokens - start.input_tokens),
		output_tokens: Math.max(0, end.output_tokens - start.output_tokens),
		cache_read_input_tokens: Math.max(
			0,
			end.cache_read_input_tokens - start.cache_read_input_tokens,
		),
		cache_creation_input_tokens: Math.max(
			0,
			end.cache_creation_input_tokens - start.cache_creation_input_tokens,
		),
		cache_creation_5m_input_tokens: Math.max(
			0,
			end.cache_creation_5m_input_tokens - start.cache_creation_5m_input_tokens,
		),
		cache_creation_1h_input_tokens: Math.max(
			0,
			end.cache_creation_1h_input_tokens - start.cache_creation_1h_input_tokens,
		),
	})

const closeUsage = async (
	tx: Tx,
	operation: string,
	start: UsageCounters,
	end: UsageCounters,
): Promise<ModelUsage> => {
	const usage = await tx.doc(SettledUsage, operation, usageSince(start, end))
	return copyModelUsage(usage)
}

const setActiveCounters = (
	active: {
		input_tokens: number
		output_tokens: number
		cache_read_input_tokens: number
		cache_creation_input_tokens: number
		cache_creation_5m_input_tokens: number
		cache_creation_1h_input_tokens: number
	},
	total: UsageCounters,
) => {
	active.input_tokens = total.input_tokens
	active.output_tokens = total.output_tokens
	active.cache_read_input_tokens = total.cache_read_input_tokens
	active.cache_creation_input_tokens = total.cache_creation_input_tokens
	active.cache_creation_5m_input_tokens = total.cache_creation_5m_input_tokens
	active.cache_creation_1h_input_tokens = total.cache_creation_1h_input_tokens
}

export type BeginTurnUsageResult =
	| { readonly status: "ready" }
	| { readonly status: "waiting"; readonly operationId: string }
	| { readonly status: "finalize"; readonly operationId: string }
	| { readonly status: "conflict" }
	| { readonly status: "stale" }

export const beginTurnUsage = (
	pi: Harness,
	operation: string,
	turn: number,
	savedTurn: number | undefined,
	finalizedPrevious?: string,
): Promise<BeginTurnUsageResult> =>
	pi.commit(async (tx) => {
		const active = await tx.doc(ActiveUsage)
		if (active.operation === operation) {
			return { status: "ready" as const }
		}
		if (turn < active.turn) {
			return { status: "stale" as const }
		}
		if (turn === active.turn && savedTurn !== turn) {
			return { status: "conflict" as const }
		}
		const previousOperation = active.operation
		const previous =
			previousOperation === null
				? undefined
				: await tx.submissionByRequest(ROOT_CONVERSATION_ID, previousOperation)
		if (
			previousOperation !== null &&
			(previous?.status === "queued" || previous?.status === "placed")
		) {
			return { status: "waiting" as const, operationId: previousOperation }
		}
		if (
			previousOperation !== null &&
			previous !== undefined &&
			finalizedPrevious !== previousOperation
		) {
			return { status: "finalize" as const, operationId: previousOperation }
		}
		if (previousOperation !== null && previous !== undefined) {
			await closeUsage(tx, previousOperation, active, await totalUsage(tx, previousOperation))
		}
		// The new operation has no input yet, so its start counts the root alone.
		const total = await totalUsage(tx, operation)
		// Retain the turn before admission can yield to MCP discovery or submit the input.
		await tx.doc(OperationTurn, operation, turn)
		active.operation = operation
		active.turn = turn
		setActiveCounters(active, total)
		return { status: "ready" as const }
	}, BACKGROUND_CONTEXT)

export const settleTurnUsage = async (pi: Harness, operation: string): Promise<ModelUsage> => {
	const closed = await pi.commit(async (tx) => {
		const active = await tx.doc(ActiveUsage)
		if (active.operation !== operation) {
			return undefined
		}
		const usage = await closeUsage(tx, operation, active, await totalUsage(tx, operation))
		active.operation = null
		return usage
	}, BACKGROUND_CONTEXT)
	if (closed !== undefined) {
		return closed
	}
	const saved = await pi.snapshot(SettledUsage, operation, BACKGROUND_CONTEXT)
	if (saved === undefined) {
		throw new Error("Missing Pi operation usage receipt")
	}
	return copyModelUsage(saved)
}

const pauseKey = (operation: string, segment: number) => `${operation}:segment:${segment}`

export const pauseTurnUsage = async (
	pi: Harness,
	operation: string,
	pause: string,
	segment?: number,
	acknowledged?: () => Promise<Reported | undefined>,
): Promise<ModelUsage> => {
	// An older caller also resumes without a segment. Its receipt used a read-and-debit protocol.
	const legacyKey = `${operation}:pause:${pause}`
	const legacy = await pi.snapshot(SettledUsage, legacyKey, BACKGROUND_CONTEXT)
	if (legacy !== undefined) {
		return copyModelUsage(legacy)
	}
	if (segment === undefined) {
		const recorded = await pi.commit(async (tx) => {
			const active = await tx.doc(ActiveUsage)
			if (active.operation !== operation) {
				return undefined
			}
			const total = await totalUsage(tx, operation)
			const usage = await closeUsage(tx, legacyKey, active, total)
			setActiveCounters(active, total)
			return usage
		}, BACKGROUND_CONTEXT)
		return recorded ?? { input_tokens: 0, output_tokens: 0 }
	}
	const key = pauseKey(operation, segment)
	const saved = await pi.snapshot(PausedUsage, key, BACKGROUND_CONTEXT)
	if (saved !== undefined) {
		return copyModelUsage(saved.usage)
	}
	const reported = await acknowledged?.()
	const recorded = await pi.commit(async (tx) => {
		const active = await tx.doc(ActiveUsage)
		if (active.operation !== operation) {
			return undefined
		}
		const watermark = await totalUsage(tx, operation)
		const { usage } = await tx.doc(PausedUsage, key, {
			usage: usageSince(active, watermark),
			watermark,
			...(reported === undefined
				? {}
				: { reportedTools: reported.tools, reportedMcpErrors: reported.mcpErrors }),
		})
		return copyModelUsage(usage)
	}, BACKGROUND_CONTEXT)
	return recorded ?? { input_tokens: 0, output_tokens: 0 }
}

export interface Reported {
	readonly tools: Array<string>
	readonly mcpErrors: Array<string>
}

export const lastReported = async (
	pi: Harness,
	operation: string,
	segment = 1,
): Promise<Reported> => {
	if (segment <= 1) {
		return { tools: [], mcpErrors: [] }
	}
	const previous = await pi.snapshot(
		PausedUsage,
		pauseKey(operation, segment - 1),
		BACKGROUND_CONTEXT,
	)
	return { tools: previous?.reportedTools ?? [], mcpErrors: previous?.reportedMcpErrors ?? [] }
}

export const enterTurnUsageSegment = async (
	pi: Harness,
	operation: string,
	segment: number,
): Promise<ModelUsage | undefined> => {
	const existing = await pi.snapshot(PausedUsage, pauseKey(operation, segment), BACKGROUND_CONTEXT)
	if (existing !== undefined) {
		return copyModelUsage(existing.usage)
	}
	if (segment <= 1) {
		return undefined
	}
	// The Session starts a successor segment only after it commits the preceding pause.
	const previous = await pi.snapshot(
		PausedUsage,
		pauseKey(operation, segment - 1),
		BACKGROUND_CONTEXT,
	)
	if (previous !== undefined) {
		await pi.commit(async (tx) => {
			const active = await tx.doc(ActiveUsage)
			if (active.operation !== operation) {
				return
			}
			const { watermark } = previous
			active.input_tokens = Math.max(active.input_tokens, watermark.input_tokens)
			active.output_tokens = Math.max(active.output_tokens, watermark.output_tokens)
			active.cache_read_input_tokens = Math.max(
				active.cache_read_input_tokens,
				watermark.cache_read_input_tokens,
			)
			active.cache_creation_input_tokens = Math.max(
				active.cache_creation_input_tokens,
				watermark.cache_creation_input_tokens,
			)
			active.cache_creation_5m_input_tokens = Math.max(
				active.cache_creation_5m_input_tokens,
				watermark.cache_creation_5m_input_tokens,
			)
			active.cache_creation_1h_input_tokens = Math.max(
				active.cache_creation_1h_input_tokens,
				watermark.cache_creation_1h_input_tokens,
			)
		}, BACKGROUND_CONTEXT)
	}
	return undefined
}
