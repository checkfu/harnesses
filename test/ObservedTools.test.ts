import { describe, expect, it } from "vitest"
import {
	createObservedToolLedger,
	isValidObservedToolEvent,
	NATIVE_OBSERVED_TASK_ID_START,
	openObservedTools,
} from "../src/Harness/Native/ObservedTools.ts"

describe("Observed native tool event pipeline", () => {
	it("namespaces tool_use_id per turn and flushes adjacent [tool_use, tool_result] pairs", () => {
		const ledger = createObservedToolLedger(3)
		const first = ledger.recordStart({
			rawId: "call_1",
			name: "read",
			input: { path: "README.md" },
		})
		const second = ledger.recordStart({
			rawId: "call_2",
			name: "bash",
			input: { command: "ls" },
		})
		expect(first).toEqual({ allowed: true, taskId: 1, toolUseId: "tu_3_1" })
		expect(second).toEqual({ allowed: true, taskId: 2, toolUseId: "tu_3_2" })

		// Finish out of order; flush must still emit strictly adjacent [tool_use, tool_result] pairs in start order.
		expect(ledger.recordResult({ rawId: "call_2", text: "README.md\n", isError: false })).toBe(true)
		expect(ledger.recordResult({ rawId: "call_1", text: "# Hello", isError: false })).toBe(true)

		const events = ledger.flush()
		expect(events.map((e) => `${e.type}:${e.tool_use_id}`)).toEqual([
			"tool_use:tu_3_1",
			"tool_result:tu_3_1",
			"tool_use:tu_3_2",
			"tool_result:tu_3_2",
		])
		expect(events.every(isValidObservedToolEvent)).toBe(true)
	})

	it("synthesizes unconfirmed error tool_result when container crashes mid-tool", () => {
		const ledger = createObservedToolLedger(2)
		ledger.recordStart({ rawId: "call_ok", name: "read", input: { path: "a.txt" } })
		ledger.recordResult({ rawId: "call_ok", text: "ok", isError: false })
		ledger.recordStart({ rawId: "call_hanging", name: "bash", input: { command: "sleep 999" } })

		expect(ledger.pendingCount()).toBe(1)
		// Non-crash flush omits unsettled calls.
		expect(ledger.flush({ crashed: false })).toHaveLength(2)

		// Crash flush synthesizes is_error: true, unconfirmed: true so tool_use is never orphaned.
		const crashedEvents = ledger.flush({ crashed: true })
		expect(crashedEvents).toHaveLength(4)
		expect(crashedEvents[2]).toMatchObject({
			type: "tool_use",
			tool_use_id: "tu_2_2",
			name: "bash",
		})
		expect(crashedEvents[3]).toMatchObject({
			type: "tool_result",
			tool_use_id: "tu_2_2",
			is_error: true,
			unconfirmed: true,
		})
		expect(crashedEvents.every(isValidObservedToolEvent)).toBe(true)
	})

	it("enforces the per-turn tool call limit and restores cleanly from snapshot", () => {
		const ledger = createObservedToolLedger(1, undefined, 2)
		expect(ledger.recordStart({ rawId: "a", name: "read", input: {} }).allowed).toBe(true)
		expect(ledger.recordStart({ rawId: "b", name: "read", input: {} }).allowed).toBe(true)
		expect(ledger.recordStart({ rawId: "c", name: "read", input: {} })).toEqual({
			allowed: false,
			reason: "tool_limit_exceeded",
		})
		expect(ledger.overflowed()).toBe(true)

		const restored = createObservedToolLedger(1, ledger.snapshot(), 2)
		expect(restored.overflowed()).toBe(true)
		expect(restored.pendingCount()).toBe(2)
		expect(restored.recordResult({ rawId: "a", text: "A", isError: false })).toBe(true)
		expect(restored.recordResult({ rawId: "b", text: "B", isError: false })).toBe(true)
		expect(restored.flush()).toHaveLength(4)
	})

	it("persists observed tool snapshots across pause/reload and clears KV on terminal settlement or clear", () => {
		const kv = new Map<string, unknown>()
		const storage = {
			kv: {
				get: <Value>(key: string) => kv.get(key) as Value | undefined,
				put: (key: string, value: unknown) => {
					kv.set(key, structuredClone(value))
				},
				delete: (key: string) => kv.delete(key),
			},
		}

		const beforePause = openObservedTools(storage)
		expect(
			beforePause.record("turn:1", 1, {
				rawId: "raw_1",
				name: "read",
				input: { path: "README.md" },
				output: "# Hello",
				isError: false,
			}),
		).toBe(true)
		// Duplicate rawId is ignored cleanly.
		expect(
			beforePause.record("turn:1", 1, {
				rawId: "raw_1",
				name: "read",
				input: { path: "README.md" },
				output: "# Duplicate",
				isError: false,
			}),
		).toBe(false)
		expect(kv.has("native-observed-tools:turn:1")).toBe(true)
		const pausedField = beforePause.flushField("turn:1", { keep: true })
		expect(pausedField.tool_events?.map((e) => `${e.type}:${e.tool_use_id}`)).toEqual([
			`tool_use:tu_1_${NATIVE_OBSERVED_TASK_ID_START}`,
			`tool_result:tu_1_${NATIVE_OBSERVED_TASK_ID_START}`,
		])
		// Snapshot remains in KV while paused.
		expect(kv.has("native-observed-tools:turn:1")).toBe(true)

		// Simulate DO hibernation / reload into a brand-new tracker sharing the same KV storage.
		const afterReload = openObservedTools(storage)
		expect(afterReload.hasRecorded("turn:1")).toBe(true)
		expect(
			afterReload.record("turn:1", 1, {
				rawId: "raw_2",
				name: "bash",
				input: { command: "ls" },
				output: "README.md\n",
				isError: false,
			}),
		).toBe(true)
		const finalField = afterReload.flushField("turn:1")
		expect(finalField.tool_events?.map((e) => `${e.type}:${e.tool_use_id}`)).toEqual([
			`tool_use:tu_1_${NATIVE_OBSERVED_TASK_ID_START}`,
			`tool_result:tu_1_${NATIVE_OBSERVED_TASK_ID_START}`,
			`tool_use:tu_1_${NATIVE_OBSERVED_TASK_ID_START + 1}`,
			`tool_result:tu_1_${NATIVE_OBSERVED_TASK_ID_START + 1}`,
		])
		expect(kv.has("native-observed-tools:turn:1")).toBe(false)

		// Also works with KV adapters without delete() (e.g. DeepSeekStorage typing).
		const putOnlyKv = new Map<string, unknown>()
		const putOnly = openObservedTools({
			kv: {
				get: <Value>(key: string) => putOnlyKv.get(key) as Value | undefined,
				put: (key: string, value: unknown) => {
					putOnlyKv.set(key, structuredClone(value))
				},
			},
		})
		putOnly.record("turn:2", 2, {
			rawId: "r1",
			name: "grep",
			input: { pattern: "foo" },
			output: "a.ts:1",
			isError: false,
		})
		expect(putOnly.hasRecorded("turn:2")).toBe(true)
		putOnly.clear("turn:2")
		expect(putOnly.hasRecorded("turn:2")).toBe(false)
		expect(putOnly.flush("turn:2")).toEqual([])
	})
})
