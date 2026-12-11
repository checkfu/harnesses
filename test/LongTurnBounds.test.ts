import { expect, it, vi } from "vitest"
import { openCustomHarness } from "../src/Harness/CustomHarness.ts"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import {
	DEFAULT_OPENCODE_CONTEXT_WINDOW,
	resolveOpenCodeContextWindow,
} from "../src/Harness/OpenCodeThinking.ts"
import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import {
	INLINE_CURSOR_SPILL_THRESHOLD_BYTES,
	stepResultSegmentKey,
} from "../src/Harness/SteppedHarness.ts"
import { stepAttemptKey } from "../src/Harness/CustomStepHistory.ts"
import { MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/Limits.ts"
import type { NativeStepDispatch, NativeStepResult } from "../src/Protocol/Native.ts"
import { createProviderModels } from "../src/Providers/Runtime.ts"

const encoder = new TextEncoder()

const memoryKv = () => {
	const values = new Map<string, unknown>()
	return {
		values,
		get: <A>(key: string) => values.get(key) as A | undefined,
		put: (key: string, value: unknown) => {
			values.set(key, value)
		},
		delete: (key: string) => values.delete(key),
	}
}

it("measures cursor growth, segment spill, model request bytes, and enforces the 64-call boundary across eviction", async () => {
	const session = "sess_00000000000000000000000000000000"
	const model = "fixture/model"
	const kv = memoryKv()
	const storage = {
		kv,
		sql: { exec: () => [] },
		transactionSync: <A>(action: () => A) => action(),
		sync: async () => {},
		setAlarm: async () => {},
	}
	const signal = AbortSignal.timeout(15_000)
	const turn = {
		harness: "codex" as const,
		operationId: "turn:1",
		turn: 1,
		provider: "openai",
		modelId: model,
		system: "Run up to 64 tool calls.",
		text: "Fetch all 64 chunks.",
		unpublishedOperationIds: [],
	}
	const largeChunk = "A".repeat(16_000)
	const executedIds: Array<string> = []
	const execute = vi.fn(async (_req: unknown, call: { readonly id: string }) => {
		executedIds.push(call.id)
		return {
			kind: "result" as const,
			result: {
				content: [{ type: "text" as const, text: `${call.id}:${largeChunk}` }],
				isError: false,
			},
		}
	})
	const tools = {
		list: async () => [
			{
				name: "fetch_chunk",
				description: "Fetch a chunk.",
				parameters: { type: "object" as const, properties: {} },
			},
		],
		call: execute,
	}

	let maxModelRequestBytes = 0
	let maxPreSpillCursorBytes = 0
	let maxSpilledEnvelopeBytes = 0
	let maxSegmentBytes = 0
	let maxSegments = 0
	const evictAtCall = 40
	let evictedOnce = false

	const makeDriver = () => {
		const relay = makeNativeRelay({
			session,
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const send = vi.fn(async (step: NativeStepDispatch): Promise<NativeStepResult> => {
			const reqBytes = encoder.encode(JSON.stringify(step)).byteLength
			maxModelRequestBytes = Math.max(maxModelRequestBytes, reqBytes)
			const rawCursor = kv.values.get(stepAttemptKey(turn.operationId))
			if (rawCursor !== undefined) {
				const cursorBytes = encoder.encode(JSON.stringify(rawCursor)).byteLength
				const segCount = (rawCursor as { progress?: { resultSegments?: number } }).progress
					?.resultSegments
				if (typeof segCount === "number") {
					maxSpilledEnvelopeBytes = Math.max(maxSpilledEnvelopeBytes, cursorBytes)
					maxSegments = Math.max(maxSegments, segCount)
					for (let i = 0; i < segCount; i += 1) {
						const seg = kv.values.get(stepResultSegmentKey(turn.operationId, i))
						if (seg !== undefined) {
							maxSegmentBytes = Math.max(
								maxSegmentBytes,
								encoder.encode(JSON.stringify(seg)).byteLength,
							)
						}
					}
				} else {
					maxPreSpillCursorBytes = Math.max(maxPreSpillCursorBytes, cursorBytes)
				}
			}
			const count = step.results.length
			if (count === evictAtCall && !evictedOnce) {
				evictedOnce = true
				// Verify exact ordering and contents before simulated eviction.
				expect(step.results[0]?.id).toBe("call_0")
				expect(step.results[count - 1]?.id).toBe(`call_${count - 1}`)
				// Simulate a clean pause/eviction boundary by interrupting at "ready" cursor!
				const current = kv.values.get(stepAttemptKey(turn.operationId)) as {
					readonly progress?: unknown
				}
				kv.put(stepAttemptKey(turn.operationId), {
					status: "ready",
					progress: current.progress,
				})
				throw new Error("Simulated DO eviction right after segment spill")
			}
			if (count < MAX_TOOL_CALLS_PER_TURN) {
				return {
					type: "tool_call",
					id: `call_${count}`,
					name: "fetch_chunk",
					arguments: { index: count },
				}
			}
			// Verify all 64 results are present in exact order at the boundary.
			expect(step.results).toHaveLength(MAX_TOOL_CALLS_PER_TURN)
			expect(step.results.map((r) => r.id)).toEqual(
				Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, (_, i) => `call_${i}`),
			)
			return { type: "reply", text: `Processed ${step.results.length} chunks.` }
		})
		return openNativeHarness({
			harness: "codex",
			binding: {
				format: "openai-responses",
				provider: "openai",
				model,
				endpoint: new URL("https://provider.test/v1/responses"),
				headers: {},
			},
			pricing: providerModelPrice("openai", model),
			ctx: { id: { name: session }, storage } as unknown as Parameters<
				typeof openNativeHarness
			>[0]["ctx"],
			first: turn,
			tools,
			send,
			relay,
			history: () => [],
			restoreWorkspace: () => {},
		})
	}

	// Isolate 1 runs until call 40, spills to multiple segments (> 512 KiB), then evicts.
	const firstRun = await makeDriver().settle(turn, signal)
	expect(firstRun).toMatchObject({ ok: false })
	// Reset settled status back to the spilled "ready" cursor to simulate hard DO eviction mid-turn.
	const segCountBeforeEviction = maxSegments
	expect(segCountBeforeEviction).toBeGreaterThanOrEqual(2)
	const spilledCursor = {
		status: "ready",
		progress: {
			prompt: {
				session_id: session,
				operation_id: turn.operationId,
				model,
				system: turn.system,
				input: turn.text,
				history: [],
				tools: [
					{ name: "fetch_chunk", description: "Fetch a chunk.", parameters: { type: "object" } },
				],
			},
			results: [],
			resultSegments: segCountBeforeEviction,
		},
	}
	kv.put(stepAttemptKey(turn.operationId), spilledCursor)

	// Isolate 2 resumes from the spilled segments without re-executing calls 0..39!
	const resumedOutcome = await makeDriver().settle(turn, signal)
	expect(resumedOutcome).toMatchObject({
		ok: true,
		reply: { text: "Processed 64 chunks." },
	})
	// Exactly 64 unique tool executions (at-most-once across spill & eviction)!
	expect(executedIds).toHaveLength(MAX_TOOL_CALLS_PER_TURN)
	expect(new Set(executedIds).size).toBe(MAX_TOOL_CALLS_PER_TURN)
	// Measurements at the 64-call boundary:
	expect(maxSegments).toBeGreaterThanOrEqual(2)
	expect(maxPreSpillCursorBytes).toBeLessThanOrEqual(INLINE_CURSOR_SPILL_THRESHOLD_BYTES + 20_000)
	expect(maxSegmentBytes).toBeLessThanOrEqual(INLINE_CURSOR_SPILL_THRESHOLD_BYTES + 20_000)
	expect(maxSpilledEnvelopeBytes).toBeGreaterThan(0)
	expect(maxSpilledEnvelopeBytes).toBeLessThan(10_000)
	expect(maxModelRequestBytes).toBeGreaterThan(1_000_000)
})

it("keeps old single-KV cursors readable without resultSegments", async () => {
	const kv = memoryKv()
	const storage = {
		kv,
		sync: async () => {},
		setAlarm: async () => {},
	}
	const input = {
		harness: "custom" as const,
		operationId: "turn:1",
		turn: 1,
		provider: "custom",
		modelId: "fixture-model",
		system: null,
		text: "Resume legacy cursor.",
		unpublishedOperationIds: [],
	}
	// Pre-populate a legacy single-KV cursor (no resultSegments field).
	kv.put(stepAttemptKey(input.operationId), {
		status: "ready",
		progress: {
			prompt: {
				session_id: "sess_legacy",
				operation_id: input.operationId,
				model: input.modelId,
				system: null,
				input: input.text,
				history: [],
				tools: [{ name: "ping", description: "Ping.", parameters: { type: "object" } }],
			},
			results: [
				{
					wire: {
						id: "legacy_call_1",
						name: "ping",
						arguments: {},
						text: "pong",
						is_error: false,
					},
				},
			],
		},
	})
	const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body))
		expect(body.step).toBe(2)
		expect(body.tool_results).toEqual([
			{ id: "legacy_call_1", name: "ping", arguments: {}, text: "pong", is_error: false },
		])
		return Response.json({ version: 1, type: "reply", text: "Resumed from legacy cursor." })
	})
	const driver = openCustomHarness({
		ctx: { id: { name: "sess_legacy" }, storage },
		first: input,
		tools: { list: async () => [], call: vi.fn() },
		history: () => [],
		restoreWorkspace: () => {},
		endpoint: "https://byoh.example/step",
		token: "tok",
		send,
	})
	const outcome = await driver.settle(input, AbortSignal.timeout(5000))
	expect(outcome).toMatchObject({
		ok: true,
		reply: { text: "Resumed from legacy cursor." },
	})
	expect(send).toHaveBeenCalledTimes(1)
})

it("configures OpenCode model context window from resolved model metadata with 128_000 fallback", () => {
	const models = createProviderModels({ env: {} })
	const sonnet = models.getModel("anthropic", "claude-sonnet-4-6")
	expect(sonnet?.contextWindow).toBeGreaterThan(DEFAULT_OPENCODE_CONTEXT_WINDOW)
	expect(resolveOpenCodeContextWindow(sonnet?.contextWindow)).toBe(sonnet?.contextWindow)
	expect(resolveOpenCodeContextWindow(1_000_000)).toBe(1_000_000)
	expect(resolveOpenCodeContextWindow(undefined)).toBe(128_000)
	expect(resolveOpenCodeContextWindow(0)).toBe(128_000)
	expect(resolveOpenCodeContextWindow(-1)).toBe(128_000)
})
