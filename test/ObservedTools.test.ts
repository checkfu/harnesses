import { describe, expect, it } from "vitest"
import {
	createObservedToolLedger,
	isValidObservedToolEvent,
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
})
