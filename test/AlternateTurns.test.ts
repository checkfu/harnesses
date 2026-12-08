import { expect, it, vi } from "vitest"
import { makeAlternateTurns } from "../src/Harness/AlternateTurns.ts"
import { interruptedTurn } from "../src/Harness/HarnessTurn.ts"
import { cancelOpenCodeOperation, openCodeToolPauses } from "../src/Harness/OpenCodeToolPauses.ts"
import type { HarnessTurnDriver } from "../src/Harness/HarnessTurn.ts"
import * as Schema from "effect/Schema"
import { HarnessTurnOutcome, MCP_CONNECTION_FAILED } from "../src/Harness/TurnContract.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

type Paused = Extract<HarnessTurnOutcome, { readonly ok: "paused" }>

const request: HarnessTurnRequest = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	provider: "fixture",
	modelId: "fixture-model",
	system: null,
	text: "Look up a file.",
	unpublishedOperationIds: [],
}

const fixture = (
	open: () => Promise<HarnessTurnDriver>,
	values = new Map<string, unknown>(),
	actions: Omit<Parameters<typeof makeAlternateTurns>[4], "confirmLegacyEvents"> = {
		ready: () => false,
		events: () => [],
		answerCall: () => "gone",
		awaitsResult: () => false,
	},
	stop: Omit<Parameters<typeof makeAlternateTurns>[5], "supportsImageInput" | "mcpErrors"> & {
		readonly mcpErrors?: Parameters<typeof makeAlternateTurns>[5]["mcpErrors"]
	} = {
		graceMs: 1000,
		markNativeCancelled: () => {},
		reset: async () => {},
		keepAlive: () => {},
	},
	cancelled = new Set<string>(),
) => {
	const enter = vi.fn(async (_turn: number) => true)
	const turns = makeAlternateTurns(
		{
			kv: {
				get: <T>(key: string) => values.get(key) as T | undefined,
				put: (key, value) => {
					values.set(key, value)
				},
			},
			transactionSync: (perform) => perform(),
		},
		{
			isCancelled: (id) => cancelled.has(id),
			markCancelled: (id) => {
				cancelled.add(id)
			},
		},
		enter,
		open,
		{ ...actions, confirmLegacyEvents: async () => new Set() },
		{ mcpErrors: () => [], ...stop, supportsImageInput: () => false },
	)
	return { cancelled, enter, turns }
}

it.each(["unknown", "pi", "deepseek"])("does not dispatch a stored %s request", async (harness) => {
	const stored = { ...request, harness }
	const values = new Map<string, unknown>([
		["checkfu-session-harness", request.harness],
		["harness-last-operation", request.operationId],
		[`harness-operation:${request.operationId}`, stored],
	])
	const open = vi.fn(async () => {
		throw new Error("The harness driver must stay closed.")
	})
	const { enter, turns } = fixture(open, values)
	await turns.alarm()
	await expect(turns.recover(request.operationId)).resolves.toBeNull()
	await expect(turns.run(request)).resolves.toMatchObject({
		ok: false,
		error: { error_type: "harness_mismatch", terminal: true },
	})
	await expect(turns.abort(request.operationId)).resolves.toBe(true)
	expect(values.get(`harness-operation:${request.operationId}`)).toBe(stored)
	expect(turns.closeUnsubmitted(request.operationId)).toBe(false)
	expect(enter).not.toHaveBeenCalled()
	expect(open).not.toHaveBeenCalled()
})

it.each([0, 1.5])("refuses turn %s before opening the runtime or workspace", async (turn) => {
	const values = new Map<string, unknown>()
	const open = vi.fn(async () => {
		throw new Error("The harness driver must stay closed.")
	})
	const { enter, turns } = fixture(open, values)
	await expect(turns.run({ ...request, turn })).resolves.toMatchObject({
		ok: false,
		error: { error_type: "invalid_turn", terminal: true },
	})
	expect(values.size).toBe(0)
	expect(enter).not.toHaveBeenCalled()
	expect(open).not.toHaveBeenCalled()
})

it.each(["provider-key/organization-7", "pcrd_00000000000000000000000000000001"])(
	"checks credential availability before opening the workspace and replays the same refusal for %s",
	async (modelCredentialId) => {
		const check = vi.fn(async () => false)
		const open = vi.fn(async () => {
			throw new Error("A revoked credential must keep the provider driver closed.")
		})
		const { enter, turns } = fixture(open, undefined, undefined, {
			checkModelCredential: check,
			graceMs: 1000,
			markNativeCancelled: () => {},
			reset: async () => {},
			keepAlive: () => {},
		})
		const turn = {
			...request,
			modelCredentialId,
		}
		const refused = await turns.run(turn)
		expect(refused).toMatchObject({
			ok: false,
			error: { error_type: "model_credential_unavailable", terminal: false },
		})
		expect(await turns.recover(turn.operationId)).toEqual(refused)
		expect(await turns.run(turn)).toEqual(refused)
		expect(check).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ modelCredentialId }),
			expect.any(AbortSignal),
		)
		expect(enter).not.toHaveBeenCalled()
		expect(open).not.toHaveBeenCalled()
	},
)

it("omits a stored refusal from fallback model history after a subsequent accepted turn", async () => {
	const exchange = (turn: number, text: string): HarnessTurnRequest => ({
		...request,
		operationId: `turn:${turn}`,
		turn,
		text,
	})
	const settle: HarnessTurnDriver["settle"] = async ({ turn }) => ({
		ok: true,
		reply: {
			thinking: null,
			text: `reply ${turn}`,
			input_tokens: 5,
			output_tokens: 2,
			stop_reason: { type: turn === 2 ? "refusal" : "end_turn" },
		},
	})
	const { turns } = fixture(async () => ({
		submit: async () => {},
		settle,
		abort: async () => true,
		alarm: async () => {},
	}))
	const first = exchange(1, "First accepted input.")
	const refused = exchange(2, "Refused input.")
	const later = exchange(3, "Later accepted input.")
	await turns.run(first)
	await turns.run(refused)
	await turns.run(later)
	expect(await turns.recover(refused.operationId)).toMatchObject({
		ok: true,
		reply: { text: "reply 2", stop_reason: { type: "refusal" } },
	})
	expect(turns.history(exchange(4, "Follow up."))).toEqual([
		{ user: first.text, assistant: "reply 1" },
		{ user: later.text, assistant: "reply 3" },
	])
})

it("fences an in-flight submission and confirms cancellation once", async () => {
	const entering = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const startModel = vi.fn()
	const submit = vi.fn(async (_request: HarnessTurnRequest, signal?: AbortSignal) => {
		entering.resolve()
		await release.promise
		signal?.throwIfAborted()
		startModel()
	})
	const abort = vi.fn(async () => true)
	const settle = vi.fn(async () => interruptedTurn)
	const { cancelled, turns } = fixture(async () => ({
		submit,
		abort,
		settle,
		alarm: async () => {},
	}))
	const run = turns.run(request)
	await entering.promise
	const duplicateRun = turns.run(request)
	const cancel = turns.abort(request.operationId)
	const duplicateCancel = turns.abort(request.operationId)
	const recover = turns.recover(request.operationId)
	await Promise.resolve()
	expect(cancelled.has(request.operationId)).toBe(true)
	expect(abort).not.toHaveBeenCalled()
	release.resolve()
	await expect(Promise.all([cancel, duplicateCancel])).resolves.toEqual([true, true])
	await expect(Promise.all([run, duplicateRun, recover])).resolves.toEqual([
		interruptedTurn,
		interruptedTurn,
		interruptedTurn,
	])
	await expect(turns.abort(request.operationId)).resolves.toBe(true)
	await expect(turns.run(request)).resolves.toEqual(interruptedTurn)
	expect(submit).toHaveBeenCalledTimes(1)
	expect(abort).toHaveBeenCalledExactlyOnceWith(request.operationId)
	expect(startModel).not.toHaveBeenCalled()
	expect(settle).not.toHaveBeenCalled()
})

it.each(["recover", "alarm"])(
	"retries cancellation from %s when the driver loses the acknowledgement for an admitted operation",
	async (trigger) => {
		const admitted = Promise.withResolvers<void>()
		const acknowledgement = Promise.withResolvers<void>()
		const submit = vi.fn(async () => {
			admitted.resolve()
			await acknowledgement.promise
			throw new Error("Submission acknowledgement was lost.")
		})
		const abort = vi
			.fn(async () => true)
			.mockRejectedValueOnce(new Error("Cancellation acknowledgement was lost."))
		const settle = vi.fn(async () => interruptedTurn)
		const alarm = vi.fn(async () => {
			expect(abort).toHaveBeenCalledTimes(2)
		})
		const { turns } = fixture(async () => ({ submit, abort, settle, alarm }))
		const run = turns.run(request)
		await admitted.promise
		const cancel = turns.abort(request.operationId)
		const stopped = Promise.allSettled([run, cancel])
		acknowledgement.resolve()
		expect(await stopped).toEqual([
			{ status: "fulfilled", value: interruptedTurn },
			{ status: "fulfilled", value: true },
		])
		if (trigger === "alarm") {
			await turns.alarm()
		}
		expect(alarm).toHaveBeenCalledTimes(trigger === "alarm" ? 1 : 0)
		await expect(turns.recover(request.operationId)).resolves.toEqual(interruptedTurn)
		await expect(turns.run(request)).resolves.toEqual(interruptedTurn)
		expect(submit).toHaveBeenCalledTimes(1)
		expect(abort).toHaveBeenCalledTimes(2)
		expect(settle).not.toHaveBeenCalled()
	},
)

it.each([
	{ separateSegment: true, cumulative: false },
	{ separateSegment: false, cumulative: false },
	{ separateSegment: true, cumulative: true },
	{ separateSegment: false, cumulative: true },
])(
	"reopens a parked turn and accounts for its pause once (separate span $separateSegment, cumulative $cumulative)",
	async ({ separateSegment, cumulative }) => {
		const deepSeek = { ...request, harness: "deepseek" } as const
		const data = new Map<string, unknown>()
		const pendingCall = {
			tool_use_id: "tu_1_2",
			awaits: "result",
			name: "lookup",
			mcp_server_name: "",
			input: {},
		} as const
		const secondCall = { ...pendingCall, tool_use_id: "tu_1_3" }
		const toolEvents = [
			{
				type: "tool_use",
				tool_use_id: "tu_1_1",
				name: "read",
				input: { path: "/workspace/records" },
			},
			{
				type: "tool_result",
				tool_use_id: "tu_1_1",
				content: [{ type: "text", text: "Read records." }],
				is_error: false,
			},
		] as const
		const paused: HarnessTurnOutcome = {
			ok: "paused",
			calls: [pendingCall, secondCall],
			tool_events: toolEvents,
		}
		const usage = { input_tokens: 3, output_tokens: 2 }
		const answers = new Set<string>()
		const actions: Parameters<typeof makeAlternateTurns>[4] = {
			ready: (id) => answers.has(id),
			awaitsResult: (id) => id === pendingCall.tool_use_id && !answers.has(id),
			events: () => toolEvents,
			confirmLegacyEvents: async () => new Set(),
			answerCall: (id) => {
				answers.add(id)
				return "delivered"
			},
		}
		const submit = vi.fn(async () => {})
		const open = vi.fn(async (): Promise<HarnessTurnDriver> => ({
			submit,
			...(cumulative ? { usageIsSegmentTotal: true as const } : {}),
			settle: async () =>
				answers.size === 2
					? {
							ok: true,
							reply: {
								thinking: null,
								text: "The order is ready.",
								input_tokens: cumulative && !separateSegment ? 10 : 7,
								output_tokens: cumulative && !separateSegment ? 3 : 1,
								stop_reason: { type: "end_turn" },
							},
						}
					: { ...paused, model_usage: usage, tool_events: [] },
			abort: async () => true,
			alarm: async () => {},
		}))
		const mcpError = {
			mcp_server_name: "docs",
			type: MCP_CONNECTION_FAILED,
			message: "The MCP server refused the request (403).",
			attempt: 1,
		} as const
		const stop = {
			graceMs: 1000,
			markNativeCancelled: () => {},
			reset: async () => {},
			keepAlive: () => {},
			mcpErrors: () => [mcpError],
			toolResultImageSupport: (admitted: HarnessTurnRequest) =>
				admitted.harness === "deepseek" ? { maxImages: 8 } : undefined,
		}
		const initial = fixture(open, data, actions, stop).turns
		const first = await initial.run(deepSeek)
		expect(first).toMatchObject({ ...paused, mcp_errors: [mcpError] })
		const { tool_events: _fixtureEvents, ...reported } = first as Paused
		expect(Schema.decodeUnknownSync(HarnessTurnOutcome)(reported)).toEqual(reported)
		const restarted = fixture(open, data, actions, stop).turns
		const beforeProbe = [...data]
		expect(restarted.pendingToolResultImages(pendingCall.tool_use_id)).toEqual({ maxImages: 8 })
		expect(restarted.pendingToolResultImages(secondCall.tool_use_id)).toBeNull()
		expect(restarted.pendingToolResultImages("tu_1_99")).toBeNull()
		expect([...data]).toEqual(beforeProbe)
		expect(await restarted.recover(request.operationId)).toMatchObject({
			...paused,
			mcp_errors: [mcpError],
		})
		await restarted.alarm()
		expect(open).toHaveBeenCalledTimes(1)
		expect(submit).toHaveBeenCalledTimes(1)

		if (separateSegment) {
			expect(restarted.pauseUsage(request.operationId, "unrelated")).toEqual({
				input_tokens: 0,
				output_tokens: 0,
			})
			const batch = `${pendingCall.tool_use_id},${secondCall.tool_use_id}`
			expect(restarted.pauseUsage(request.operationId, batch, 1)).toEqual(usage)
		}
		expect(
			restarted.answerCall(pendingCall.tool_use_id, {
				type: "result",
				text: "Ready.",
				is_error: false,
			}),
		).toBe("delivered")
		expect(restarted.pendingToolResultImages(pendingCall.tool_use_id)).toBeNull()
		if (separateSegment) {
			expect(restarted.pauseUsage(request.operationId, secondCall.tool_use_id, 1)).toEqual(usage)
			expect(await restarted.recover(request.operationId, 1)).toEqual({
				ok: "paused",
				calls: [],
				pause_usage: usage,
			})
		}
		expect(
			restarted.answerCall(secondCall.tool_use_id, {
				type: "result",
				text: "Also ready.",
				is_error: false,
			}),
		).toBe("delivered")
		if (separateSegment) {
			await restarted.alarm()
			expect(submit).toHaveBeenCalledTimes(1)
			expect(await restarted.run(deepSeek)).toMatchObject({ ok: "paused", pause_usage: usage })
			expect(submit).toHaveBeenCalledTimes(1)
		}
		const reply = await restarted.recover(request.operationId, separateSegment ? 2 : 1)
		expect(reply).toMatchObject({
			ok: true,
			reply: {
				input_tokens: separateSegment ? 7 : 10,
				output_tokens: separateSegment ? 1 : 3,
			},
		})
		expect(reply).not.toHaveProperty("tool_events")
		expect(reply).not.toHaveProperty("mcp_errors")
		expect(await restarted.recover(request.operationId)).toEqual(reply)
		expect(submit).toHaveBeenCalledTimes(2)
	},
)

it("refuses an operation ID that would put two executions in one Session turn", async () => {
	const open = vi.fn(async () => {
		throw new Error("A conflicting operation must stay outside the runtime.")
	})
	const { turns, enter } = fixture(open)
	await expect(turns.run({ ...request, operationId: "turn:2" })).resolves.toMatchObject({
		ok: false,
		error: { error_type: "invalid_operation", terminal: true },
	})
	await expect(turns.recover("turn:2")).resolves.toBeNull()
	expect(enter).not.toHaveBeenCalled()
	expect(open).not.toHaveBeenCalled()
})

it.each(["submit", "abort", "reject"] as const)(
	"persists cancellation and retires the runtime when native %s cannot stop",
	async (stall) => {
		vi.useFakeTimers()
		try {
			const data = new Map<string, unknown>()
			const cancelled = new Set<string>()
			const stalled = new Promise<never>(() => {})
			const entering = Promise.withResolvers<void>()
			const submit = vi.fn(async (input: HarnessTurnRequest) => {
				if (input.turn === 1) {
					entering.resolve()
					if (stall === "submit") {
						await stalled
					}
				}
			})
			const abort = vi.fn(async () => {
				if (stall === "abort") {
					await stalled
				}
				if (stall === "reject") {
					throw new Error("The runtime kept refusing the stop.")
				}
				return true
			})
			const alarm = vi.fn(async () => {})
			const completed = {
				ok: true,
				reply: {
					thinking: null,
					text: "Next turn.",
					input_tokens: 1,
					output_tokens: 1,
					stop_reason: { type: "end_turn" },
				},
			} satisfies HarnessTurnOutcome
			const driver = {
				submit,
				abort,
				settle: async (input: HarnessTurnRequest) => (input.turn === 1 ? stalled : completed),
				alarm,
			}
			const open = vi.fn(async () => driver)
			const markNativeCancelled = vi.fn((input: HarnessTurnRequest) => {
				expect(input.operationId).toBe("turn:1")
				expect(data.has("harness-outcome:turn:1")).toBe(false)
				data.set("native-cancelled", input.operationId)
			})
			const reset = vi.fn(async () => {
				expect(data.get("native-cancelled")).toBe("turn:1")
				expect(data.get("harness-outcome:turn:1")).toEqual(interruptedTurn)
				expect(cancelled.has("turn:1")).toBe(true)
				throw new Error("The isolate was retired.")
			})
			const keepAlive = vi.fn()
			const runtime = fixture(
				open,
				data,
				undefined,
				{ graceMs: 10, markNativeCancelled, reset, keepAlive },
				cancelled,
			)
			void runtime.turns.run(request).catch(() => undefined)
			await entering.promise
			const stopping = runtime.turns.abort(request.operationId)
			const successor = { ...request, operationId: "turn:2", turn: 2 }
			const competing = runtime.turns.run(successor)
			const resetBoth = Promise.allSettled([stopping, competing])
			expect(submit.mock.calls.map(([input]) => input.turn)).toEqual([1])
			await vi.advanceTimersByTimeAsync(10)
			expect((await resetBoth).map(({ status }) => status)).toEqual(["rejected", "rejected"])
			expect(keepAlive).toHaveBeenCalledOnce()
			expect(reset).toHaveBeenCalledOnce()
			expect(markNativeCancelled).toHaveBeenCalledOnce()

			const reopened = fixture(open, structuredClone(data), undefined, undefined, cancelled).turns
			expect(await reopened.recover(request.operationId)).toEqual(interruptedTurn)
			await reopened.alarm()
			// OpenCode still services its Lifecycle jobs while the cancelled turn stays fenced.
			expect(alarm).toHaveBeenCalledOnce()
			expect(submit.mock.calls.map(([input]) => input.turn)).toEqual([1])
			expect(await reopened.recover(request.operationId)).toEqual(interruptedTurn)
			expect(await reopened.run(successor)).toEqual(completed)
			expect(submit.mock.calls.map(([input]) => input.turn)).toEqual([1, 2])
		} finally {
			vi.useRealTimers()
		}
	},
)

const successor = { ...request, operationId: "turn:2", turn: 2 }
const successorReply = {
	ok: true,
	reply: {
		thinking: null,
		text: "Next turn.",
		input_tokens: 1,
		output_tokens: 1,
		stop_reason: { type: "end_turn" },
	},
} satisfies HarnessTurnOutcome

it("reads a successor's settled receipt after an older stop releases a retry", async () => {
	const stopping = Promise.withResolvers<boolean>()
	const reply = Promise.withResolvers<HarnessTurnOutcome>()
	const submitted = Promise.withResolvers<void>()
	const submit = vi.fn(async (input: HarnessTurnRequest) => {
		if (input.turn === 2) {
			submitted.resolve()
		}
	})
	const { turns } = fixture(
		async () => ({
			submit,
			settle: async (input) => (input.turn === 2 ? reply.promise : new Promise<never>(() => {})),
			abort: async () => stopping.promise,
			alarm: async () => {},
		}),
		new Map([[`harness-operation:${request.operationId}`, request]]),
	)
	const live = turns.run(successor)
	await submitted.promise
	const aborted = turns.abort(request.operationId)
	const retry = turns.run(successor)
	reply.resolve(successorReply)
	try {
		await expect(live).resolves.toEqual(successorReply)
	} finally {
		stopping.resolve(true)
	}
	await expect(aborted).resolves.toBe(true)
	await expect(retry).resolves.toEqual(successorReply)
	expect(submit.mock.calls.map(([input]) => input.turn)).toEqual([2])
})

it("holds a successor that entered the workspace before an older stop began", async () => {
	const opened = Promise.withResolvers<void>()
	const admitted = Promise.withResolvers<boolean>()
	const stopping = Promise.withResolvers<boolean>()
	const nativeStop = Promise.withResolvers<void>()
	const submit = vi.fn(async (_input: HarnessTurnRequest) => {})
	const { turns, enter } = fixture(
		async () => ({
			submit,
			settle: async () => successorReply,
			abort: async () => {
				nativeStop.resolve()
				return stopping.promise
			},
			alarm: async () => {},
		}),
		new Map([[`harness-operation:${request.operationId}`, request]]),
	)
	enter.mockImplementationOnce(async () => {
		opened.resolve()
		return admitted.promise
	})
	const live = turns.run(successor)
	await opened.promise
	const stopped = turns.abort(request.operationId)
	await nativeStop.promise
	admitted.resolve(true)
	try {
		await new Promise((resolve) => {
			setTimeout(resolve, 0)
		})
		expect(submit).not.toHaveBeenCalled()
	} finally {
		stopping.resolve(true)
	}
	await expect(stopped).resolves.toBe(true)
	await expect(live).resolves.toEqual(successorReply)
	expect(submit.mock.calls.map(([input]) => input.turn)).toEqual([2])
})

it("fences a recovered OpenCode generation even when a successor owns the active pointer", async () => {
	const data = new Map<string, unknown>([["checkfu/opencode/active-operation", "turn:2"]])
	const storage: Parameters<typeof openCodeToolPauses>[0] = {
		kv: {
			get: <T>(key: string) => data.get(key) as T | undefined,
			put: (key, value) => {
				data.set(key, value)
			},
		},
		transactionSync: (perform) => perform(),
	}
	cancelOpenCodeOperation(storage, "turn:1")
	const recovered = openCodeToolPauses(storage, {
		list: async () => [],
		call: async () => {
			throw new Error("Tool execution is disabled in this fixture.")
		},
	})
	await expect(
		recovered.protect({
			messages: [
				{ role: "user", id: "msg_turn-1-segment-2", content: [] },
				{ role: "user", content: [], metadata: { notice: "restart" } },
			],
		}),
	).rejects.toThrow("cancelled operation")
	await expect(
		recovered.protect({
			messages: [
				{ role: "user", id: "msg_turn-1", content: [] },
				{ role: "user", id: "msg_turn-2", content: [] },
			],
		}),
	).resolves.toBeUndefined()
})

it.each(["outcome", "paused", "reported-tools"])(
	"fences an invalid retained %s before reopening its driver",
	async (row) => {
		const open = vi.fn(async () => {
			throw new Error("The driver must stay closed.")
		})
		const state = new Map<string, unknown>([
			["harness-operation:turn:1", request],
			["harness-last-operation", "turn:1"],
			["harness-" + row + ":turn:1", row === "outcome" ? { ok: "paused", calls: [] } : {}],
		])
		const { enter, turns } = fixture(open, state)
		await expect(turns.run(request)).rejects.toThrow("Invalid durable harness record")
		if (row === "reported-tools") {
			await expect(turns.alarm()).rejects.toThrow("Invalid durable harness record")
		}
		expect(enter).not.toHaveBeenCalled()
		expect(open).not.toHaveBeenCalled()
	},
)

it("refuses images it cannot pass to the model, before opening the runtime or workspace", async () => {
	const values = new Map<string, unknown>()
	const open = vi.fn(async () => {
		throw new Error("The harness driver must stay closed.")
	})
	const saveAnswer = vi.fn(() => "delivered" as const)
	const answerCall: Parameters<typeof makeAlternateTurns>[4]["answerCall"] = (
		_id,
		_answer,
		validate,
	) => validate?.() ?? saveAnswer()
	const { enter, turns } = fixture(open, values, {
		ready: () => false,
		events: () => [],
		answerCall,
		awaitsResult: () => false,
	})
	const image = { media_type: "image/png", data: "iVBORw0KGgo=" } as const
	await expect(turns.run({ ...request, images: [image] })).resolves.toMatchObject({
		ok: false,
		error: { _tag: "TurnFailed", error_type: "image_input_unsupported", terminal: true },
	})
	expect(
		turns.answerCall("tu_1_1", { type: "result", text: "shot", images: [image], is_error: false }),
	).toMatchObject({ _tag: "HarnessAnswerRefused", error_type: "image_input_unsupported" })
	expect(saveAnswer).not.toHaveBeenCalled()
	expect(values.size).toBe(0)
	expect(enter).not.toHaveBeenCalled()
	expect(open).not.toHaveBeenCalled()
})
