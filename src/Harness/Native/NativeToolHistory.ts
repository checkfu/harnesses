import * as Schema from "effect/Schema"
import { MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES } from "../../Protocol/CustomHarness.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "../../Protocol/Limits.ts"
import { NativeToolResult } from "../../Protocol/Native.ts"
import type { NativeHistoricalToolTurn } from "../../Protocol/Native.ts"
import { truncateText } from "../../Protocol/TextBounds.ts"
import type { WorkerObjectState } from "../../Protocol/Cloudflare.ts"
import type { HarnessTurnRequest } from "../TurnContract.ts"

const encoder = new TextEncoder()
const MAX_NATIVE_TOOL_HISTORY_BYTES = 128 * 1024
export const NATIVE_TOOL_HISTORY_KEY = "native-tool-history"

const NonEmpty = Schema.String.check(Schema.isMinLength(1))

const NativeToolHistoryEntry = Schema.Struct({
	turn: Schema.Int.check(Schema.isGreaterThan(0)),
	operationId: NonEmpty,
	user: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	assistant: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	results: Schema.Array(NativeToolResult).check(Schema.isMaxLength(MAX_TOOL_CALLS_PER_TURN)),
})
type NativeToolHistoryEntry = typeof NativeToolHistoryEntry.Type

export const NativeToolHistory = Schema.Array(NativeToolHistoryEntry).check(
	Schema.isMaxLength(MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES),
)
const isNativeToolHistory = Schema.is(NativeToolHistory)

type KvStore = Pick<WorkerObjectState["storage"]["kv"], "get" | "put">

const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength + 1

const readNativeToolHistory = (kv: KvStore): ReadonlyArray<NativeToolHistoryEntry> => {
	const raw = kv.get(NATIVE_TOOL_HISTORY_KEY)
	return isNativeToolHistory(raw) ? raw : []
}

export const rememberNativeToolHistory = (
	kv: KvStore,
	entry: {
		readonly turn: number
		readonly operationId: string
		readonly user: string
		readonly assistant: string
		readonly results: ReadonlyArray<typeof NativeToolResult.Type>
	},
): void => {
	if (entry.results.length === 0) {
		return
	}
	const record: NativeToolHistoryEntry = {
		turn: entry.turn,
		operationId: entry.operationId,
		user: truncateText(entry.user, MAX_MESSAGE_TEXT_LENGTH),
		assistant: truncateText(entry.assistant, MAX_MESSAGE_TEXT_LENGTH),
		results: entry.results.slice(0, MAX_TOOL_CALLS_PER_TURN),
	}
	let totalBytes = jsonBytes(record) + 2
	if (totalBytes > MAX_NATIVE_TOOL_HISTORY_BYTES) {
		return
	}
	const kept: Array<NativeToolHistoryEntry> = [record]
	for (const previous of readNativeToolHistory(kv)
		.slice(-(MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES - 1))
		.toReversed()) {
		if (previous.turn === record.turn || previous.operationId === record.operationId) {
			continue
		}
		const nextBytes = jsonBytes(previous)
		if (totalBytes + nextBytes > MAX_NATIVE_TOOL_HISTORY_BYTES) {
			break
		}
		totalBytes += nextBytes
		kept.push(previous)
	}
	kv.put(NATIVE_TOOL_HISTORY_KEY, kept.reverse())
}

export const resolveNativeToolHistory = (
	kv: KvStore,
	history: ReadonlyArray<{
		readonly turn?: number
		readonly user: string
		readonly assistant: string
	}>,
	request: Pick<HarnessTurnRequest, "turn" | "unpublishedOperationIds" | "repliesOnly">,
): ReadonlyArray<NativeHistoricalToolTurn> | undefined => {
	if (request.repliesOnly === true || history.length === 0) {
		return undefined
	}
	const saved = readNativeToolHistory(kv)
	if (saved.length === 0) {
		return undefined
	}
	const matched: Array<NativeHistoricalToolTurn> = []
	let totalBytes = 2
	for (let index = history.length - 1; index >= 0; index -= 1) {
		const exchange = history[index]
		if (exchange === undefined) {
			continue
		}
		const user = truncateText(exchange.user, MAX_MESSAGE_TEXT_LENGTH)
		const assistant = truncateText(exchange.assistant, MAX_MESSAGE_TEXT_LENGTH)
		const record = saved.findLast(
			(item) =>
				item.turn < request.turn &&
				(exchange.turn === undefined || item.turn === exchange.turn) &&
				!request.unpublishedOperationIds.includes(item.operationId) &&
				item.user === user &&
				item.assistant === assistant,
		)
		if (record === undefined) {
			continue
		}
		const item: NativeHistoricalToolTurn = {
			historyIndex: index,
			results: record.results,
		}
		const itemBytes = jsonBytes(item)
		if (totalBytes + itemBytes > MAX_NATIVE_TOOL_HISTORY_BYTES) {
			break
		}
		totalBytes += itemBytes
		matched.push(item)
	}
	return matched.length === 0 ? undefined : matched.reverse()
}
