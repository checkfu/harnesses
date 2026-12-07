import {
	CUSTOM_HARNESS_STREAM_TYPE,
	CustomHarnessRequest,
	MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES,
	MAX_CUSTOM_HARNESS_REQUEST_BYTES,
	MAX_CUSTOM_HARNESS_RESPONSE_BYTES,
	MAX_CUSTOM_HARNESS_TOOL_CALLS,
} from "../src/Protocol/CustomHarness.ts"
import type { CustomHarnessStreamFrame } from "../src/Protocol/CustomHarness.ts"
import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import {
	CUSTOM_HARNESS_STEP_TIMEOUT_MS,
	openCustomHarness,
} from "../src/Harness/CustomHarness.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import { interruptedTurn } from "../src/Harness/HarnessTurn.ts"
import type {
	HarnessParkedCall,
	HarnessTurnRequest,
} from "../src/Harness/TurnContract.ts"
import type { StartRuntimePreview } from "../src/Harness/TurnPreviews.ts"

const input: HarnessTurnRequest = {
	operationId: "turn:2",
	turn: 2,
	provider: "fixture",
	modelId: "my-model",
	system: "Keep file changes small.",
	systemContext: "An input file is available.",
	text: "Copy the output.",
	unpublishedOperationIds: [],
}

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(CustomHarnessRequest), {
	onExcessProperty: "error",
})

const call = {
	version: 1,
	type: "tool_call",
	id: "writing",
	name: "write",
	arguments: { path: "/mnt/session/outputs/report.txt", content: "Done." },
} as const

const reply = { version: 1, type: "reply", text: "Saved the report." } as const

const writeTool = {
	name: "write",
	description: "Save a file.",
	parameters: { type: "object" },
} as const
const lookup = {
	name: "lookup_order",
	description: "Look up an order.",
	parameters: { type: "object" },
} as const
const lookupCall = {
	version: 1,
	type: "tool_call",
	id: "look-up",
	name: lookup.name,
	arguments: { order: "7" },
} as const
const action: HarnessParkedCall = {
	tool_use_id: "tu_2_5",
	awaits: "result",
	name: lookup.name,
	mcp_server_name: "",
	input: lookupCall.arguments,
}

const fixture = (history: CustomHarnessRequest["history"] = []) => {
	const state = new Map<string, unknown>()
	const setAlarm = vi.fn(async () => {})
	const put = vi.fn((key: string, value: unknown) => {
		state.set(key, value)
	})
	const sync = vi.fn(async () => {})
	const send = vi.fn<typeof fetch>()
	const tools = vi.fn<HarnessToolHost["list"]>(async () => [writeTool])
	const execute = vi.fn<HarnessToolHost["call"]>(async () => ({
		kind: "result",
		result: { content: [{ type: "text", text: "Wrote report.txt." }], isError: false },
	}))
	const restoreWorkspace = vi.fn()
	const open = (values = state, startPreview?: StartRuntimePreview) =>
		openCustomHarness({
			ctx: {
				id: { name: "sess_fixture" },
				storage: {
					setAlarm,
					sync,
					kv: {
						get: <T>(key: string) => values.get(key) as T | undefined,
						put: (key, value) => {
							if (values === state) {
								put(key, value)
							} else {
								values.set(key, value)
							}
						},
					},
				},
			},
			first: input,
			tools: { list: tools, call: execute },
			endpoint: "https://harness.example/step",
			token: "test-authorization",
			history: () => history,
			restoreWorkspace,
			send,
			...(startPreview === undefined ? {} : { startPreview }),
		})
	return { open, send, execute, tools, setAlarm, put, sync, state, restoreWorkspace }
}

it("sends combined input from more than one queued message", async () => {
	const { open, send } = fixture()
	send.mockResolvedValueOnce(Response.json(reply))
	const text = `${"a".repeat(16_384)}\nNext queued message`
	await expect(
		open().settle({ ...input, text }, new AbortController().signal),
	).resolves.toMatchObject({
		ok: true,
	})
	expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({ input: text })
})

it.each(["application/json", CUSTOM_HARNESS_STREAM_TYPE])(
	"retains a capped BYOH reply on %s across reopening",
	async (contentType) => {
		const { open, send } = fixture()
		const capped = { ...reply, text: "Available partial reply.", truncated: true }
		const terminal = JSON.stringify(capped)
		send.mockResolvedValueOnce(new Response(terminal, { headers: { "content-type": contentType } }))
		const signal = new AbortController().signal
		const outcome = await open().settle(input, signal)
		expect(outcome).toMatchObject({
			ok: true,
			reply: { text: capped.text, truncated: true, stop_reason: { type: "end_turn" } },
		})
		expect(await open().settle(input, signal)).toEqual(outcome)
		expect(send).toHaveBeenCalledTimes(1)
	},
)

it.each([
	["no terminal frame", [{ version: 1, type: "text_delta", text: "Tentative" }]],
	["two terminal frames", [call, reply]],
	["a delta after a tool call", [call, { version: 1, type: "text_delta", text: "Tentative" }]],
	["an unknown field", [{ ...call, extra: true }]],
	["a platform-owned stop reason", [{ ...reply, stop_reason: "budget_unavailable" }]],
])("refuses an NDJSON stream with %s before it can run a tool", async (_label, frames) => {
	const { open, send, execute } = fixture()
	send.mockResolvedValueOnce(
		new Response(frames.map((frame) => JSON.stringify(frame)).join("\n"), {
			headers: { "content-type": CUSTOM_HARNESS_STREAM_TYPE },
		}),
	)
	await expect(open().settle(input, new AbortController().signal)).resolves.toMatchObject({
		ok: false,
		error: { error_type: "custom_harness_response_invalid" },
	})
	expect(execute).not.toHaveBeenCalled()
})

it("decodes fragmented UTF-8 and a mixed-case stream media type", async () => {
	const { open, send } = fixture()
	const text = "🙂".repeat(1024)
	const bytes = new TextEncoder().encode(
		`${JSON.stringify({ version: 1, type: "text_delta", text })}\r\n${JSON.stringify({ ...reply, text })}`,
	)
	let offset = 0
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset === bytes.byteLength) {
				controller.close()
				return
			}
			controller.enqueue(bytes.subarray(offset, offset + 1))
			offset += 1
		},
	})
	send.mockResolvedValueOnce(
		new Response(body, { headers: { "content-type": "Application/X-NDJSON; Charset=UTF-8" } }),
	)
	await expect(open().settle(input, new AbortController().signal)).resolves.toMatchObject({
		ok: true,
		reply: { text },
	})
})

it.each(["application/json", CUSTOM_HARNESS_STREAM_TYPE])(
	"rejects malformed UTF-8 in an otherwise valid %s reply",
	async (contentType) => {
		const { open, send, execute } = fixture()
		const encoder = new TextEncoder()
		const [prefix, suffix] = JSON.stringify({ ...reply, text: "PLACEHOLDER" }).split("PLACEHOLDER")
		const bytes = Uint8Array.of(...encoder.encode(prefix), 0xff, ...encoder.encode(suffix))
		send.mockResolvedValueOnce(new Response(bytes, { headers: { "content-type": contentType } }))
		await expect(open().settle(input, new AbortController().signal)).resolves.toMatchObject({
			ok: false,
			error: { error_type: "custom_harness_response_invalid" },
		})
		expect(execute).not.toHaveBeenCalled()
	},
)

it("rejects an unfinished UTF-8 sequence after a complete terminal frame", async () => {
	const { open, send, execute } = fixture()
	const bytes = Uint8Array.of(...new TextEncoder().encode(`${JSON.stringify(call)}\n`), 0xf0)
	send.mockResolvedValueOnce(
		new Response(bytes, { headers: { "content-type": CUSTOM_HARNESS_STREAM_TYPE } }),
	)
	expect(await open().settle(input, new AbortController().signal)).toMatchObject({
		ok: false,
		error: { error_type: "custom_harness_response_invalid" },
	})
	expect(execute).not.toHaveBeenCalled()
})

it("publishes streamed previews in order while a terminal reply awaits the end of the body", async () => {
	const { open, send } = fixture()
	const controls = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
	const awaitingEnd = Promise.withResolvers<void>()
	const encoder = new TextEncoder()
	const frame = (value: CustomHarnessStreamFrame) => encoder.encode(`${JSON.stringify(value)}\n`)
	const body = new ReadableStream<Uint8Array>(
		{
			start: controls.resolve,
			pull: () => {
				awaitingEnd.resolve()
			},
		},
		{ highWaterMark: 0 },
	)
	const stream = await controls.promise
	stream.enqueue(frame({ version: 1, type: "thinking_start" }))
	stream.enqueue(frame({ version: 1, type: "text_delta", text: reply.text }))
	stream.enqueue(frame(reply))
	send.mockResolvedValueOnce(
		new Response(body, { headers: { "content-type": CUSTOM_HARNESS_STREAM_TYPE } }),
	)
	const previews: Array<string> = []
	const settled = vi.fn()
	const finished = open(undefined, () => ({
		startedAt: 42,
		thinking: () => previews.push("thinking"),
		text: (_part, text) => previews.push(text),
		matches: (text) => previews.at(-1) === text,
	})).settle(input, new AbortController().signal)
	void finished.then(settled)
	try {
		await awaitingEnd.promise
		expect(previews).toEqual(["thinking", reply.text])
		expect(settled).not.toHaveBeenCalled()
	} finally {
		stream.close()
	}
	expect(await finished).toMatchObject({
		ok: true,
		reply: { text: reply.text, response_started_at: 42 },
	})
})

it("reopens a parked step and uses its durable answer without sending the preceding steps again", async () => {
	const { open, send, execute, tools, state } = fixture()
	tools.mockResolvedValueOnce([writeTool, lookup])
	send
		.mockResolvedValueOnce(Response.json(call))
		.mockResolvedValueOnce(Response.json(lookupCall))
		.mockResolvedValueOnce(Response.json(reply))
	execute.mockImplementationOnce(async () => ({
		kind: "result",
		result: { content: [{ type: "text", text: "Wrote report.txt." }], isError: false },
	}))
	let answered = false
	execute.mockImplementation(async () =>
		answered
			? {
					kind: "result",
					result: { content: [{ type: "text", text: "order 7 shipped" }], isError: false },
				}
			: { kind: "paused", action },
	)
	const signal = new AbortController().signal
	const pausing = await open().settle(input, signal)
	expect(pausing).toMatchObject({
		ok: "paused",
		calls: [action],
	})
	expect(pausing).not.toHaveProperty("model_usage")
	expect(send).toHaveBeenCalledTimes(2)
	const durable = structuredClone(state)
	expect(await open(durable).settle(input, signal)).toEqual(pausing)
	answered = true
	const resumed = await open(durable).settle(input, signal)
	expect(resumed).toMatchObject({ ok: true, reply: { text: reply.text } })
	expect(resumed).not.toHaveProperty("tool_events")
	expect(send).toHaveBeenCalledTimes(3)
	expect(tools).toHaveBeenCalledTimes(1)
	const steps = send.mock.calls.map(([, init]) => decodeRequest(init?.body))
	expect(steps.map(({ step }) => step)).toEqual([1, 2, 3])
	expect(steps[2]).toMatchObject({
		operation_id: input.operationId,
		tools: [writeTool, lookup],
		tool_results: [
			{ id: call.id, name: call.name, arguments: call.arguments, text: "Wrote report.txt." },
			{
				id: lookupCall.id,
				name: lookupCall.name,
				arguments: lookupCall.arguments,
				text: "order 7 shipped",
				is_error: false,
			},
		],
	})
	expect(execute.mock.calls.map(([, call]) => call)).toEqual([
		{ id: call.id, name: call.name, arguments: call.arguments },
		...Array.from({ length: 3 }, () => ({
			id: lookupCall.id,
			name: lookupCall.name,
			arguments: lookupCall.arguments,
		})),
	])
	expect(await open(durable).settle(input, signal)).toEqual(resumed)
	expect(send).toHaveBeenCalledTimes(3)
})

it("keeps a parked step interrupted after a cold abort and a later answer", async () => {
	const { open, send, execute, tools, state } = fixture()
	tools.mockResolvedValueOnce([lookup])
	send.mockResolvedValueOnce(Response.json(lookupCall))
	execute.mockResolvedValueOnce({ kind: "paused", action })
	const signal = new AbortController().signal
	expect(await open().settle(input, signal)).toMatchObject({ ok: "paused", calls: [action] })
	const durable = structuredClone(state)
	await expect(open(durable).abort(input.operationId)).resolves.toBe(true)
	execute.mockResolvedValue({
		kind: "result",
		result: { content: [], isError: false },
	})
	expect(await open(durable).settle(input, signal)).toEqual(interruptedTurn)
	expect(send).toHaveBeenCalledTimes(1)
	expect(execute).toHaveBeenCalledTimes(1)
})

it("refuses to change the identity of a recovered parked action", async () => {
	const { open, send, execute, tools } = fixture()
	tools.mockResolvedValueOnce([lookup])
	send.mockResolvedValueOnce(Response.json(lookupCall))
	execute.mockResolvedValueOnce({ kind: "paused", action })
	const signal = new AbortController().signal
	expect(await open().settle(input, signal)).toMatchObject({ ok: "paused", calls: [action] })
	execute.mockResolvedValueOnce({ kind: "paused", action: { ...action, tool_use_id: "tu_2_6" } })
	expect(await open().settle(input, signal)).toMatchObject({
		ok: false,
		error: { error_type: "custom_harness_action_changed" },
	})
	expect(send).toHaveBeenCalledTimes(1)
})

it("sends admitted context and tool results and replays the settled receipt without delivery", async () => {
	const history = Array.from({ length: 20 }, (_, index) => ({
		user: `user ${index}`,
		assistant: `assistant ${index}`,
	}))
	const { open, send, execute, put, sync, setAlarm } = fixture(history)
	send
		.mockResolvedValueOnce(Response.json(call))
		.mockResolvedValueOnce(
			Response.json({ ...reply, usage: { input_tokens: 42, output_tokens: 6 } }),
		)
	const driver = open()
	const signal = new AbortController().signal
	await driver.submit(input, signal)
	expect(send).not.toHaveBeenCalled()
	const outcome = await driver.settle(input, signal)
	expect(outcome).toMatchObject({
		ok: true,
		reply: { text: reply.text, input_tokens: 42, output_tokens: 6 },
	})
	expect(send).toHaveBeenCalledTimes(2)
	expect(setAlarm).toHaveBeenCalledBefore(put)
	expect(put).toHaveBeenCalledBefore(sync)
	expect(sync).toHaveBeenCalledBefore(send)
	const [url, init] = send.mock.calls[0] ?? []
	expect(url).toBe("https://harness.example/step")
	expect(init).toMatchObject({
		method: "POST",
		redirect: "manual",
		headers: { authorization: "Bearer test-authorization" },
	})
	expect(decodeRequest(init?.body)).toMatchObject({
		version: 1,
		session_id: "sess_fixture",
		operation_id: input.operationId,
		step: 1,
		model: input.modelId,
		system: input.system,
		system_context: input.systemContext,
		input: input.text,
		history: history.slice(-MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES),
		tools: [{ name: "write", description: "Save a file.", parameters: { type: "object" } }],
		tool_results: [],
	})
	expect(decodeRequest(send.mock.calls[1]?.[1]?.body)).toMatchObject({
		operation_id: input.operationId,
		step: 2,
		tool_results: [
			{
				id: call.id,
				name: call.name,
				arguments: call.arguments,
				text: "Wrote report.txt.",
				is_error: false,
			},
		],
	})
	expect(execute).toHaveBeenCalledTimes(1)
	expect(execute).toHaveBeenCalledWith(input, expect.objectContaining({ name: call.name }), signal)
	expect(await open().settle(input, signal)).toEqual(outcome)
	expect(send).toHaveBeenCalledTimes(2)
})

it.each([
	["unknown version", { ...reply, version: 2 }],
	["unrecognized fields", { ...reply, internal_details: "fixture-private" }],
	["overlong reply", { ...reply, text: "x".repeat(16_385) }],
	["invalid usage", { ...reply, usage: { input_tokens: -1 } }],
	["oversized tool arguments", { ...call, arguments: { content: "x".repeat(16_385) } }],
])("refuses a response with %s before it can cause an effect", async (_label, value) => {
	const { open, send, execute } = fixture()
	send.mockResolvedValueOnce(Response.json(value))
	expect(await open().settle(input, new AbortController().signal)).toMatchObject({
		ok: false,
		error: { error_type: "custom_harness_response_invalid" },
	})
	expect(execute).not.toHaveBeenCalled()
})

it("refuses a stream beyond the response byte limit and cancels its reader", async () => {
	const { open, send, execute } = fixture()
	const cancel = vi.fn()
	const body = new ReadableStream({
		start: (controller) =>
			controller.enqueue(new Uint8Array(MAX_CUSTOM_HARNESS_RESPONSE_BYTES + 1)),
		cancel,
	})
	send.mockResolvedValueOnce(new Response(body))
	expect(await open().settle(input, new AbortController().signal)).toMatchObject({
		ok: false,
		error: { error_type: "custom_harness_response_invalid" },
	})
	expect(cancel).toHaveBeenCalledTimes(1)
	expect(execute).not.toHaveBeenCalled()
})

it.each([0, 1])(
	"applies one byte budget across a terminal frame and trailing records (%i)",
	async (extra) => {
		const { open, send } = fixture()
		const content = `${JSON.stringify(reply)}\n`
		const first = `${content}${" ".repeat(1000)}\n`
		const second = " ".repeat(MAX_CUSTOM_HARNESS_RESPONSE_BYTES - first.length + extra)
		const encoder = new TextEncoder()
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(first))
				controller.enqueue(encoder.encode(second))
				controller.close()
			},
		})
		send.mockResolvedValueOnce(
			new Response(body, { headers: { "content-type": CUSTOM_HARNESS_STREAM_TYPE } }),
		)
		expect(await open().settle(input, new AbortController().signal)).toMatchObject(
			extra === 0
				? { ok: true, reply: { text: reply.text } }
				: { ok: false, error: { error_type: "custom_harness_response_invalid" } },
		)
	},
)

it.each(["application/json", CUSTOM_HARNESS_STREAM_TYPE])(
	"interrupts a pending %s body read without waiting for its cancel hook",
	async (contentType) => {
		const { open, send, execute } = fixture()
		const read = Promise.withResolvers<void>()
		const cleanup = Promise.withResolvers<void>()
		const cancel = vi.fn(() => cleanup.promise)
		const owner = new AbortController()
		const body = new ReadableStream<Uint8Array>(
			{ pull: () => read.resolve(), cancel },
			{ highWaterMark: 0 },
		)
		send.mockResolvedValueOnce(new Response(body, { headers: { "content-type": contentType } }))
		const settled = open().settle(input, owner.signal)
		try {
			await read.promise
			owner.abort()
			expect(await settled).toEqual(interruptedTurn)
			expect(cancel).toHaveBeenCalledTimes(1)
			expect(body.locked).toBe(false)
			expect(execute).not.toHaveBeenCalled()
		} finally {
			cleanup.resolve()
		}
	},
)

it("bounds the encoded request before sending it", async () => {
	const { open, send } = fixture()
	const request = { ...input, systemContext: "é".repeat(MAX_CUSTOM_HARNESS_REQUEST_BYTES / 2) }
	expect(await open().settle(request, new AbortController().signal)).toMatchObject({
		ok: false,
		error: { error_type: "custom_harness_request_limit" },
	})
	expect(send).not.toHaveBeenCalled()
})

it("refuses redirects without a second request or exposing remote text", async () => {
	const { open, send } = fixture()
	send.mockResolvedValueOnce(
		new Response("fixture-private", {
			status: 307,
			headers: { location: "https://other.example/step" },
		}),
	)
	const outcome = await open().settle(input, new AbortController().signal)
	expect(outcome).toMatchObject({ ok: false, error: { error_type: "custom_harness_unavailable" } })
	expect(JSON.stringify(outcome)).not.toContain("fixture-private")
	expect(send).toHaveBeenCalledTimes(1)
})

it.each(["unavailable", "repeated"])(
	"does not execute an %s workspace tool request",
	async (kind) => {
		const { open, send, execute } = fixture()
		if (kind === "repeated") {
			send.mockResolvedValueOnce(Response.json(call)).mockResolvedValueOnce(Response.json(call))
		} else {
			send.mockResolvedValueOnce(Response.json({ ...call, name: "unknown" }))
		}
		expect(await open().settle(input, new AbortController().signal)).toMatchObject({
			ok: false,
			error: { error_type: "custom_harness_tool_denied" },
		})
		expect(execute).toHaveBeenCalledTimes(kind === "repeated" ? 1 : 0)
	},
)

it("can reply after 64 version 1 tool calls", async () => {
	const { open, send, execute } = fixture()
	send.mockImplementation(async (_url, init) => {
		const request = decodeRequest(String(init?.body))
		const completed = request.tool_results.length
		if (completed === MAX_CUSTOM_HARNESS_TOOL_CALLS) {
			expect(request.tool_results.map(({ id }) => id)).toEqual(
				Array.from({ length: MAX_CUSTOM_HARNESS_TOOL_CALLS }, (_, index) => `write-${index + 1}`),
			)
			return Response.json(reply)
		}
		return Response.json({ ...call, id: `write-${request.step}` })
	})
	expect(await open().settle(input, new AbortController().signal)).toMatchObject({
		ok: true,
		reply: { text: reply.text },
	})
	expect(execute).toHaveBeenCalledTimes(64)
	expect(send).toHaveBeenCalledTimes(65)
})

it("never executes a 65th version 1 tool call", async () => {
	const { open, send, execute } = fixture()
	let index = 0
	send.mockImplementation(async () => Response.json({ ...call, id: `write-${++index}` }))
	expect(await open().settle(input, new AbortController().signal)).toMatchObject({
		ok: false,
		error: { error_type: "tool_limit", terminal: false },
	})
	expect(send).toHaveBeenCalledTimes(65)
	expect(execute).toHaveBeenCalledTimes(64)
})

const holdTransport = (send: ReturnType<typeof fixture>["send"]) => {
	const entered = Promise.withResolvers<AbortSignal>()
	send.mockImplementation(async (_url, init) => {
		const signal = init?.signal
		if (signal === null || signal === undefined) {
			throw new Error("Expected a transport abort signal.")
		}
		return new Promise<Response>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true })
			entered.resolve(signal)
		})
	})
	return entered.promise
}

it("interrupts cold recovery after an ambiguous send and cancels active transport on stop", async () => {
	const { open, send, state } = fixture()
	const entered = holdTransport(send)
	const owner = new AbortController()
	const former = open().settle(input, owner.signal)
	const transport = await entered
	const recovered = await open(new Map(state)).settle(input, new AbortController().signal)
	expect(recovered).toEqual(interruptedTurn)
	owner.abort()
	expect(await former).toEqual(interruptedTurn)
	expect(transport.aborted).toBe(true)
	expect(send).toHaveBeenCalledTimes(1)
})

it("restores a legacy workspace receipt if the next HTTP step is ambiguous after restart", async () => {
	const { open, send, execute, state, restoreWorkspace } = fixture()
	send.mockResolvedValueOnce(Response.json(call))
	const entered = holdTransport(send)
	const owner = new AbortController()
	const former = open().settle(input, owner.signal)
	try {
		await entered
		const durable = structuredClone(state)
		const { step: _step, tool_results, ...prompt } = decodeRequest(send.mock.calls[1]?.[1]?.body)
		durable.set("custom-attempt:turn:2", {
			status: "sending",
			progress: {
				prompt,
				results: tool_results.map((wire) => ({ wire, taskId: 1 })),
				eventOffset: 0,
			},
		})
		const signal = new AbortController().signal
		const recovered = await open(durable).settle(input, signal)
		expect(recovered).toEqual(interruptedTurn)
		expect(restoreWorkspace).toHaveBeenCalledExactlyOnceWith(
			input,
			1,
			{ id: call.id, name: call.name, arguments: call.arguments },
			{ content: [{ type: "text", text: "Wrote report.txt." }], isError: false },
			undefined,
		)
		expect(await open(durable).settle(input, signal)).toEqual(recovered)
		expect(send).toHaveBeenCalledTimes(2)
		expect(execute).toHaveBeenCalledTimes(1)
	} finally {
		owner.abort()
		await former
	}
})

it("aborts transport at the step deadline and does not retry", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	try {
		const { open, send } = fixture()
		const entered = holdTransport(send)
		const settled = open().settle(input, new AbortController().signal)
		const transport = await entered
		await vi.advanceTimersByTimeAsync(CUSTOM_HARNESS_STEP_TIMEOUT_MS)
		expect(await settled).toMatchObject({
			ok: false,
			error: { error_type: "custom_harness_timeout" },
		})
		expect(transport.aborted).toBe(true)
		expect(send).toHaveBeenCalledTimes(1)
	} finally {
		vi.useRealTimers()
	}
})
