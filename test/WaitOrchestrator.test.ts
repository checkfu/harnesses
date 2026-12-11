import { describe, expect, it } from "vitest"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../src/Protocol/SessionFields.ts"
import { makeWaitOrchestrator } from "../src/Harness/Native/WaitOrchestrator.ts"
import type { HarnessParkedCall } from "../src/Harness/TurnContract.ts"

const createMemoryWaitStorage = () => {
	const store = new Map<string, unknown>()
	return {
		kv: {
			get: <Value>(key: string) => store.get(key) as Value | undefined,
			put: (key: string, value: unknown) => {
				store.set(key, structuredClone(value))
			},
			delete: (key: string) => store.delete(key),
		},
		list: async <Value>({ prefix }: { prefix?: string } = {}) =>
			new Map(
				Array.from(store.entries())
					.filter(([key]) => prefix === undefined || key.startsWith(prefix))
					.map(([key, value]) => [key, structuredClone(value) as Value]),
			),
		sync: async () => {},
	}
}

const sampleAction = (
	id: string,
	awaits: "confirmation" | "result" = "confirmation",
): HarnessParkedCall => ({
	tool_use_id: id,
	awaits,
	name: "send_email",
	mcp_server_name: "mail",
	input: { to: "ops@example.com" },
})

describe("WaitOrchestrator", () => {
	it("emits PauseTurn immediately and resolves inline when answered within warm window W", async () => {
		const storage = createMemoryWaitStorage()
		const paused: Array<string> = []
		let executions = 0

		const orchestrator = makeWaitOrchestrator({
			storage,
			warmWindowMs: 2000,
			onPause: (action) => {
				paused.push(action.tool_use_id)
			},
			executeApproved: async () => {
				executions += 1
				return { isError: false, content: [{ type: "text", text: "email-sent" }] }
			},
		})

		const action = sampleAction("tu_1_1")
		const waitPromise = orchestrator.parkAndWait("turn:1", action, new AbortController().signal)

		// PauseTurn was emitted immediately before delivery.
		await Promise.resolve()
		await Promise.resolve()
		expect(paused).toEqual(["tu_1_1"])

		const delivered = await orchestrator.deliverAnswer("tu_1_1", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(delivered).toEqual({ mode: "warm_delivered", toolUseId: "tu_1_1" })

		const resolution = await waitPromise
		expect(resolution).toEqual({
			mode: "warm",
			result: { isError: false, content: [{ type: "text", text: "email-sent" }] },
		})
		expect(executions).toBe(1)

		// Duplicate delivery is an idempotent no-op and never re-executes the side effect.
		const duplicate = await orchestrator.deliverAnswer("tu_1_1", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(duplicate).toEqual({ mode: "already_delivered", toolUseId: "tu_1_1" })
		expect(executions).toBe(1)
	})

	it("defers after warm window W expires and executes once in DO for cold resume", async () => {
		const storage = createMemoryWaitStorage()
		let executions = 0

		const orchestrator = makeWaitOrchestrator({
			storage,
			warmWindowMs: 25,
			onPause: () => {},
			executeApproved: async () => {
				executions += 1
				return { isError: false, content: [{ type: "text", text: "cold-approved-result" }] }
			},
		})

		const action = sampleAction("tu_1_2")
		const resolution = await orchestrator.parkAndWait(
			"turn:1",
			action,
			new AbortController().signal,
		)
		expect(resolution).toEqual({ mode: "deferred", action })
		expect(orchestrator.getRecord("tu_1_2")?.state).toBe("waiting_cold")

		// Answer arrives after container exited (cold path).
		const cold = await orchestrator.deliverAnswer("tu_1_2", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(cold).toEqual({
			mode: "cold_resume",
			toolUseId: "tu_1_2",
			result: { isError: false, content: [{ type: "text", text: "cold-approved-result" }] },
		})
		expect(executions).toBe(1)

		// Ready result is persisted for cold container resume and not re-executed on replay.
		const ready = await orchestrator.takeReadyResults("turn:1")
		expect(ready).toHaveLength(1)
		expect(ready[0]?.action.tool_use_id).toBe("tu_1_2")
		expect(ready[0]?.result.content).toEqual([{ type: "text", text: "cold-approved-result" }])

		await orchestrator.markDelivered("tu_1_2")
		expect(await orchestrator.takeReadyResults("turn:1")).toEqual([])
	})

	it("returns denial without executing approved action and supports custom tool results", async () => {
		const storage = createMemoryWaitStorage()
		let executions = 0
		const orchestrator = makeWaitOrchestrator({
			storage,
			warmWindowMs: 0,
			onPause: () => {},
			executeApproved: async () => {
				executions += 1
				return { isError: false, content: [{ type: "text", text: "should-not-run" }] }
			},
		})

		await orchestrator.parkAndWait(
			"turn:2",
			sampleAction("tu_2_1", "confirmation"),
			new AbortController().signal,
		)
		const denied = await orchestrator.deliverAnswer("tu_2_1", {
			type: "confirmation",
			allow: false,
			deny_message: "User declined.",
		})
		expect(denied).toEqual({
			mode: "cold_resume",
			toolUseId: "tu_2_1",
			result: { isError: true, content: [{ type: "text", text: "User declined." }] },
		})
		expect(executions).toBe(0)

		await orchestrator.parkAndWait(
			"turn:2",
			sampleAction("tu_2_2", "result"),
			new AbortController().signal,
		)
		const custom = await orchestrator.deliverAnswer("tu_2_2", {
			type: "result",
			text: "custom-output",
			is_error: false,
		})
		expect(custom).toEqual({
			mode: "cold_resume",
			toolUseId: "tu_2_2",
			result: { isError: false, content: [{ type: "text", text: "custom-output" }] },
		})
	})

	it("rejects expired waits without executing approved side effects and preserves backward compatibility for pre-TTL records", async () => {
		const storage = createMemoryWaitStorage()
		let clock = 1000
		let executions = 0
		const orchestrator = makeWaitOrchestrator({
			storage,
			warmWindowMs: 0,
			waitTtlMs: 60_000,
			now: () => clock,
			onPause: () => {},
			executeApproved: async () => {
				executions += 1
				return { isError: false, content: [{ type: "text", text: "executed" }] }
			},
		})

		const action = sampleAction("tu_3_1")
		await orchestrator.parkAndWait("turn:3", action, new AbortController().signal)
		expect(orchestrator.getRecord("tu_3_1")?.expiresAt).toBe(61_000)

		// Advance clock past TTL before answering.
		clock = 61_000
		const expired = await orchestrator.deliverAnswer("tu_3_1", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(expired).toEqual({ mode: "expired", toolUseId: "tu_3_1" })
		expect(executions).toBe(0)
		// Re-parking or repeating late delivery never refreshes expiry or executes.
		await orchestrator.parkAndWait("turn:3", action, new AbortController().signal)
		expect(
			await orchestrator.deliverAnswer("tu_3_1", {
				type: "confirmation",
				allow: true,
				deny_message: "",
			}),
		).toEqual({ mode: "expired", toolUseId: "tu_3_1" })
		expect(executions).toBe(0)
		expect(await orchestrator.takeReadyResults("turn:3")).toEqual([])

		// Pre-TTL persisted wait record lacking expiresAt still resolves once cleanly.
		storage.kv.put("native-wait:tu_legacy_1", {
			operationId: "turn:4",
			toolUseId: "tu_legacy_1",
			action: sampleAction("tu_legacy_1"),
			state: "waiting_cold",
			createdAt: 100,
		})
		const legacy = await orchestrator.deliverAnswer("tu_legacy_1", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(legacy).toMatchObject({ mode: "cold_resume", toolUseId: "tu_legacy_1" })
		expect(executions).toBe(1)
	})

	it("blocks approved execution when authority was revoked while still permitting denial, and bounds retained result text", async () => {
		const storage = createMemoryWaitStorage()
		let executions = 0
		let authorized = false
		const orchestrator = makeWaitOrchestrator({
			storage,
			warmWindowMs: 0,
			verifyAuthority: () => authorized,
			onPause: () => {},
			executeApproved: async () => {
				executions += 1
				return {
					isError: false,
					content: [{ type: "text", text: "x".repeat(MAX_TOOL_RESULT_TEXT_LENGTH + 500) }],
				}
			},
		})

		await orchestrator.parkAndWait("turn:5", sampleAction("tu_5_1"), new AbortController().signal)
		const revoked = await orchestrator.deliverAnswer("tu_5_1", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(revoked).toEqual({ mode: "authority_revoked", toolUseId: "tu_5_1" })
		expect(executions).toBe(0)

		// Denial does not execute any side effect and still resolves cleanly.
		const denied = await orchestrator.deliverAnswer("tu_5_1", {
			type: "confirmation",
			allow: false,
			deny_message: "Revoked by operator.",
		})
		expect(denied).toEqual({
			mode: "cold_resume",
			toolUseId: "tu_5_1",
			result: { isError: true, content: [{ type: "text", text: "Revoked by operator." }] },
		})
		expect(executions).toBe(0)

		// When authorized, retained ReadyToolResult is bounded to MAX_TOOL_RESULT_TEXT_LENGTH.
		authorized = true
		await orchestrator.parkAndWait("turn:6", sampleAction("tu_6_1"), new AbortController().signal)
		const approved = await orchestrator.deliverAnswer("tu_6_1", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(approved.mode).toBe("cold_resume")
		if (approved.mode === "cold_resume") {
			const text =
				approved.result.content[0]?.type === "text" ? approved.result.content[0].text : ""
			expect(text.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_TEXT_LENGTH)
		}
		expect(orchestrator.getRecord("tu_6_1")?.readyResult?.text.length).toBeLessThanOrEqual(
			MAX_TOOL_RESULT_TEXT_LENGTH,
		)
		expect(executions).toBe(1)
	})
})
