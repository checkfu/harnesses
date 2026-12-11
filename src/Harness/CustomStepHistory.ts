import * as Schema from "effect/Schema"
import {
	HistoricalCustomToolResults,
	MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES,
} from "../Protocol/CustomHarness.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/Limits.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import type { SteppedHarnessContext, StepRequest } from "./SteppedHarness.ts"
import { turnOperationId } from "./TurnContract.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"

const encoder = new TextEncoder()
const maxHistoryBytes = 128 * 1024
const historyKey = "custom-step-history"
type Store = SteppedHarnessContext["ctx"]["storage"]["kv"]

const ToolHistory = Schema.Struct({
	turn: Schema.Int,
	scopeDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
	user: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	toolResults: HistoricalCustomToolResults,
})
type ToolHistory = typeof ToolHistory.Type
export const CustomStepHistory = Schema.Array(ToolHistory).check(
	Schema.isMaxLength(MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES),
)
const isCustomStepHistory = Schema.is(CustomStepHistory)
const isPublishedReply = Schema.is(
	Schema.Struct({
		status: Schema.Literal("settled"),
		outcome: Schema.Struct({
			ok: Schema.Literal(true),
			reply: Schema.Struct({
				text: Schema.String,
				stop_reason: Schema.Struct({ type: Schema.String }),
			}),
		}),
	}),
)

export const stepAttemptKey = (operationId: string) => `custom-attempt:${operationId}`
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength + 1

const readHistory = (storage: Store) => {
	const rows = storage.get(historyKey)
	return isCustomStepHistory(rows) ? rows : []
}

export const textOnlyStepHistory = (history: StepRequest["history"]): StepRequest["history"] =>
	history.some(({ tool_results }) => tool_results !== undefined)
		? history.map(({ user, assistant }) => ({ user, assistant }))
		: history

export const boundedStepHistory = (
	history: ReturnType<SteppedHarnessContext["history"]>,
	storage: Store,
	request: HarnessTurnRequest,
	scopeDigest: string | undefined,
): StepRequest["history"] => {
	const last = history.slice(-MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES)
	const published =
		scopeDigest === undefined || request.repliesOnly === true
			? []
			: (request.published?.slice(-MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES) ?? [])
	const retained = published.length === 0 ? [] : readHistory(storage)
	const kept: Array<StepRequest["history"][number]> = []
	let size = 0
	for (const exchange of last.reverse()) {
		const bounded = {
			user: truncateText(exchange.user, MAX_MESSAGE_TEXT_LENGTH),
			assistant: truncateText(exchange.assistant, MAX_MESSAGE_TEXT_LENGTH),
		}
		const textBytes = bytes(bounded)
		if (size + textBytes > maxHistoryBytes) {
			break
		}
		const allowed = published.find(
			({ turn, user, assistant }) =>
				turn === exchange.turn &&
				turn < request.turn &&
				user === bounded.user &&
				assistant === bounded.assistant,
		)
		if (allowed !== undefined) {
			const record = retained.find(
				({ turn, scopeDigest: digest, user }) =>
					turn === allowed.turn && digest === scopeDigest && user === bounded.user,
			)
			const operation = turnOperationId(allowed.turn)
			const settled =
				record === undefined || request.unpublishedOperationIds.includes(operation)
					? undefined
					: storage.get(stepAttemptKey(operation))
			if (
				record !== undefined &&
				isPublishedReply(settled) &&
				settled.outcome.reply.stop_reason.type !== "refusal" &&
				truncateText(settled.outcome.reply.text, MAX_MESSAGE_TEXT_LENGTH) === bounded.assistant
			) {
				const entry = { ...bounded, tool_results: record.toolResults }
				const entryBytes = bytes(entry)
				if (size + entryBytes <= maxHistoryBytes) {
					kept.push(entry)
					size += entryBytes
					continue
				}
			}
		}
		kept.push(bounded)
		size += textBytes
	}
	return kept.reverse()
}

export const rememberToolHistory = (
	storage: Store,
	turn: number,
	scopeDigest: string,
	step: StepRequest,
) => {
	const toolResults = step.tool_results.map(({ content, ...result }) => ({
		...result,
		...(content?.some(({ type }) => type === "image") ? { truncated: true as const } : {}),
	}))
	if (toolResults.length === 0) {
		return
	}

	const entry = {
		turn,
		scopeDigest,
		user: truncateText(step.input, MAX_MESSAGE_TEXT_LENGTH),
		toolResults,
	}
	let size = bytes(entry) + 2
	if (size > maxHistoryBytes) {
		return
	}

	const kept: Array<ToolHistory> = [entry]
	for (const previous of readHistory(storage)
		.slice(-(MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES - 1))
		.toReversed()) {
		if (previous.turn === turn) {
			continue
		}
		size += bytes(previous)
		if (size > maxHistoryBytes) {
			break
		}
		kept.push(previous)
	}
	storage.put(historyKey, kept.reverse())
}
