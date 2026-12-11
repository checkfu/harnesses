import * as Schema from "effect/Schema"
import {
	MAX_TOOL_CALLS_PER_TURN,
	MAX_TOOL_INPUT_JSON_LENGTH,
	ToolEvent,
} from "../../Protocol/SessionFields.ts"
import type { ToolEvent as ToolEventType } from "../../Protocol/SessionFields.ts"
import { boundToolEvents, toolUseId, turnCalls } from "../../Protocol/ToolEventBounds.ts"
import type {
	McpToolOf,
	TranscriptToolResult,
	TranscriptToolUse,
} from "../../Protocol/ToolEventBounds.ts"
import { truncateText } from "../../Protocol/TextBounds.ts"

const UNCONFIRMED_CRASH_TEXT =
	"The harness container ended before reporting a result for this tool call."

const ObservedToolRecord = Schema.Struct({
	taskId: Schema.Int.check(Schema.isGreaterThan(0)),
	rawId: Schema.String,
	name: Schema.String,
	input: Schema.JsonObject,
	truncatedInput: Schema.optionalKey(Schema.Literal(true)),
	subagentId: Schema.optionalKey(Schema.String),
	result: Schema.optionalKey(
		Schema.Struct({
			text: Schema.String,
			isError: Schema.Boolean,
			truncated: Schema.optionalKey(Schema.Literal(true)),
			unconfirmed: Schema.optionalKey(Schema.Literal(true)),
			usePublished: Schema.optionalKey(Schema.Literal(true)),
		}),
	),
})
type ObservedToolRecord = typeof ObservedToolRecord.Type

export const ObservedToolLedgerSnapshot = Schema.Struct({
	turn: Schema.Int.check(Schema.isGreaterThan(0)),
	nextTaskId: Schema.Int.check(Schema.isGreaterThan(0)),
	records: Schema.Array(ObservedToolRecord),
	overflowed: Schema.Boolean,
})
export type ObservedToolLedgerSnapshot = typeof ObservedToolLedgerSnapshot.Type

interface ObservedToolStartInput {
	readonly rawId: string
	readonly name: string
	readonly input: Schema.JsonObject
	readonly subagentId?: string
}

interface ObservedToolResultInput {
	readonly rawId: string
	readonly text: string
	readonly isError: boolean
	readonly truncated?: true
	readonly unconfirmed?: true
	readonly usePublished?: true
}

type ObservedToolAdmission =
	| { readonly allowed: true; readonly taskId: number; readonly toolUseId: string }
	| { readonly allowed: false; readonly reason: "tool_limit_exceeded" }

interface ClampedInput {
	readonly input: Schema.JsonObject
	readonly truncated?: true
}

const clampInputObject = (input: Schema.JsonObject): ClampedInput => {
	const serialized = JSON.stringify(input)
	if (serialized.length <= MAX_TOOL_INPUT_JSON_LENGTH) {
		return { input }
	}
	return {
		input: {
			_truncated_input_preview: truncateText(
				serialized,
				Math.min(2048, MAX_TOOL_INPUT_JSON_LENGTH - 64),
			),
		},
		truncated: true,
	}
}

export interface ObservedToolLedger {
	readonly recordStart: (call: ObservedToolStartInput) => ObservedToolAdmission
	readonly recordResult: (result: ObservedToolResultInput) => boolean
	readonly toolUseIdOf: (rawId: string) => string | undefined
	readonly overflowed: () => boolean
	readonly pendingCount: () => number
	readonly snapshot: () => ObservedToolLedgerSnapshot
	readonly flush: (options?: {
		readonly crashed?: boolean
		readonly mcpToolOf?: McpToolOf
	}) => ReadonlyArray<ToolEventType>
}

export const createObservedToolLedger = (
	turn: number,
	initial?: ObservedToolLedgerSnapshot,
	limit = MAX_TOOL_CALLS_PER_TURN,
	startTaskId = 1,
): ObservedToolLedger => {
	let nextTaskId = initial?.nextTaskId ?? startTaskId
	let didOverflow = initial?.overflowed ?? false
	const records: Array<ObservedToolRecord> = initial === undefined ? [] : [...initial.records]
	const byRawId = new Map<string, number>()
	for (let index = 0; index < records.length; index += 1) {
		const record = records[index]
		if (record !== undefined && record.result === undefined) {
			byRawId.set(record.rawId, index)
		}
	}

	return {
		recordStart: (call) => {
			const existingIndex = byRawId.get(call.rawId)
			if (existingIndex !== undefined) {
				const existing = records[existingIndex]
				if (existing !== undefined) {
					return {
						allowed: true,
						taskId: existing.taskId,
						toolUseId: toolUseId(turn, existing.taskId),
					}
				}
			}
			if (records.length >= limit) {
				didOverflow = true
				return { allowed: false, reason: "tool_limit_exceeded" }
			}
			const taskId = nextTaskId
			nextTaskId += 1
			const clamped = clampInputObject(call.input)
			const record: ObservedToolRecord = {
				taskId,
				rawId: call.rawId,
				name: call.name,
				input: clamped.input,
				...(clamped.truncated === true ? { truncatedInput: true as const } : {}),
				...(call.subagentId === undefined ? {} : { subagentId: call.subagentId }),
			}
			const index = records.push(record) - 1
			byRawId.set(call.rawId, index)
			return {
				allowed: true,
				taskId,
				toolUseId: toolUseId(turn, taskId),
			}
		},
		recordResult: (result) => {
			const index = byRawId.get(result.rawId)
			if (index === undefined) {
				return false
			}
			const existing = records[index]
			if (existing === undefined) {
				return false
			}
			records[index] = {
				...existing,
				result: {
					text: result.text,
					isError: result.isError,
					...(result.truncated === true ? { truncated: true as const } : {}),
					...(result.unconfirmed === true ? { unconfirmed: true as const } : {}),
					...(result.usePublished === true ? { usePublished: true as const } : {}),
				},
			}
			byRawId.delete(result.rawId)
			return true
		},
		toolUseIdOf: (rawId) => {
			const index = byRawId.get(rawId)
			if (index !== undefined) {
				const existing = records[index]
				if (existing !== undefined) {
					return toolUseId(turn, existing.taskId)
				}
			}
			const finished = records.findLast((record) => record.rawId === rawId)
			return finished === undefined ? undefined : toolUseId(turn, finished.taskId)
		},
		overflowed: () => didOverflow,
		pendingCount: () => byRawId.size,
		snapshot: () => ({
			turn,
			nextTaskId,
			records: [...records],
			overflowed: didOverflow,
		}),
		flush: (options = {}) => {
			const crashed = options.crashed === true
			const calls = turnCalls()
			const bounds = boundToolEvents(turn, options.mcpToolOf, calls)
			for (const record of records) {
				const syntheticKey = `${record.taskId}:${record.rawId}`
				const useEvent: TranscriptToolUse = {
					id: syntheticKey,
					name: record.name,
					input: record.input,
					...(record.truncatedInput === true ? { truncated: true as const } : {}),
					...(record.subagentId === undefined ? {} : { subagent_id: record.subagentId }),
				}
				const result =
					record.result ??
					(crashed
						? {
								text: UNCONFIRMED_CRASH_TEXT,
								isError: true,
								unconfirmed: true as const,
							}
						: undefined)
				if (result === undefined) {
					continue
				}
				bounds.use(useEvent)
				const resultEvent: TranscriptToolResult = {
					id: syntheticKey,
					task_id: record.taskId,
					content: [{ type: "text", text: result.text }],
					is_error: result.isError,
					...(result.truncated === true ? { truncated: true as const } : {}),
					...(result.unconfirmed === true ? { unconfirmed: true as const } : {}),
					...(result.usePublished === true ? { use_published: true as const } : {}),
				}
				bounds.result(resultEvent)
			}
			return bounds.events()
		},
	}
}

export const isValidObservedToolEvent = Schema.is(ToolEvent)

const isObservedToolLedgerSnapshot = Schema.is(ObservedToolLedgerSnapshot)
const OBSERVED_TOOLS_KEY_PREFIX = "native-observed-tools:"
const observedToolsKey = (operationId: string) => `${OBSERVED_TOOLS_KEY_PREFIX}${operationId}`

export const NATIVE_OBSERVED_TASK_ID_START = 100_001

export interface ObservedToolsStorage {
	readonly kv: {
		readonly get: <Value = unknown>(key: string) => Value | undefined
		readonly put: (key: string, value: unknown) => void
		readonly delete?: (key: string) => boolean
	}
}

interface ObservedToolEntry {
	readonly rawId: string
	readonly name: string
	readonly input: Schema.JsonObject
	readonly output: string
	readonly isError: boolean
	readonly truncated?: true
}

export interface ObservedToolTracker {
	readonly ensure: (operationId: string, turn: number) => ObservedToolLedger
	readonly record: (operationId: string, turn: number, entry: ObservedToolEntry) => boolean
	readonly hasRecorded: (operationId: string) => boolean
	readonly flush: (
		operationId: string,
		options?: {
			readonly crashed?: boolean
			readonly keep?: boolean
			readonly mcpToolOf?: McpToolOf
		},
	) => ReadonlyArray<ToolEventType>
	readonly flushField: (
		operationId: string,
		options?: {
			readonly crashed?: boolean
			readonly keep?: boolean
			readonly mcpToolOf?: McpToolOf
		},
	) => { readonly tool_events?: Array<ToolEventType> }
	readonly clear: (operationId: string) => void
}

export const openObservedTools = (
	storage: ObservedToolsStorage,
	options?: {
		readonly limit?: number
		readonly startTaskId?: number
	},
): ObservedToolTracker => {
	const limit = options?.limit ?? MAX_TOOL_CALLS_PER_TURN
	const startTaskId = options?.startTaskId ?? NATIVE_OBSERVED_TASK_ID_START
	const ledgers = new Map<string, ObservedToolLedger>()

	const readSnapshot = (operationId: string): ObservedToolLedgerSnapshot | undefined => {
		const stored = storage.kv.get<unknown>(observedToolsKey(operationId))
		return isObservedToolLedgerSnapshot(stored) ? stored : undefined
	}

	const clearStored = (operationId: string) => {
		const key = observedToolsKey(operationId)
		if (storage.kv.delete !== undefined) {
			storage.kv.delete(key)
		} else {
			storage.kv.put(key, undefined)
		}
	}

	const ensure = (operationId: string, turn: number): ObservedToolLedger => {
		const existing = ledgers.get(operationId)
		if (existing !== undefined) {
			return existing
		}
		const snapshot = readSnapshot(operationId)
		const restored = snapshot !== undefined && snapshot.turn === turn ? snapshot : undefined
		const created = createObservedToolLedger(turn, restored, limit, startTaskId)
		ledgers.set(operationId, created)
		return created
	}

	const loadExisting = (operationId: string): ObservedToolLedger | undefined => {
		const existing = ledgers.get(operationId)
		if (existing !== undefined) {
			return existing
		}
		const snapshot = readSnapshot(operationId)
		if (snapshot === undefined) {
			return undefined
		}
		const restored = createObservedToolLedger(snapshot.turn, snapshot, limit, startTaskId)
		ledgers.set(operationId, restored)
		return restored
	}

	const flush: ObservedToolTracker["flush"] = (operationId, flushOptions = {}) => {
		const ledger = loadExisting(operationId)
		const events =
			ledger?.flush({
				...(flushOptions.crashed === undefined ? {} : { crashed: flushOptions.crashed }),
				...(flushOptions.mcpToolOf === undefined ? {} : { mcpToolOf: flushOptions.mcpToolOf }),
			}) ?? []
		if (flushOptions.keep !== true) {
			ledgers.delete(operationId)
			clearStored(operationId)
		}
		return events
	}

	return {
		ensure,
		record: (operationId, turn, entry) => {
			const ledger = ensure(operationId, turn)
			if (ledger.toolUseIdOf(entry.rawId) !== undefined) {
				return false
			}
			const admitted = ledger.recordStart({
				rawId: entry.rawId,
				name: entry.name,
				input: entry.input,
			})
			if (!admitted.allowed) {
				return false
			}
			ledger.recordResult({
				rawId: entry.rawId,
				text: entry.output,
				isError: entry.isError,
				...(entry.truncated === true ? { truncated: true as const } : {}),
			})
			storage.kv.put(observedToolsKey(operationId), ledger.snapshot())
			return true
		},
		hasRecorded: (operationId) => {
			const ledger = loadExisting(operationId)
			return ledger !== undefined && ledger.snapshot().records.length > 0
		},
		flush,
		flushField: (operationId, flushOptions) => {
			const events = flush(operationId, flushOptions)
			return events.length === 0 ? {} : { tool_events: [...events] }
		},
		clear: (operationId) => {
			ledgers.delete(operationId)
			clearStored(operationId)
		},
	}
}
