import { timingSafeEqual } from "node:crypto"
import {
	CustomHarnessRequest,
	CustomHarnessRequestV2,
	CustomHarnessResponse,
	MAX_CUSTOM_HARNESS_TOOL_ARGUMENT_LENGTH,
	MAX_CUSTOM_HARNESS_V2_REQUEST_BYTES,
} from "../src/Protocol/CustomHarness.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../src/Protocol/Limits.ts"
import * as Schema from "effect/Schema"
import { afterEach, expect, it, vi } from "vitest"
import worker from "../examples/custom-harness/worker.mjs"
import { openCustomHarness } from "../src/Harness/CustomHarness.ts"

const encodeStep = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequest))
const decodeResponse = Schema.decodeUnknownSync(Schema.fromJsonString(CustomHarnessResponse), {
	onExcessProperty: "error",
})
const token = "fixture-harness-token"
const tool = {
	name: "read_report",
	description: "Read the report.",
	parameters: { type: "object" },
}
const text = 'Report text with a marker like "truncated": false.\n'
const result = {
	id: "read-once",
	name: tool.name,
	arguments: { section: 7 },
	text,
	is_error: false,
}

const providerAnswer = (finish_reason, message, usage) =>
	Response.json({ choices: [{ finish_reason, message }], usage })

const step = async (tool_results = [], number = 1, signal) => {
	const response = await worker.fetch(
		new Request("https://harness.example.test/step", {
			method: "POST",
			signal,
			headers: { authorization: "Bearer " + token },
			body: encodeStep({
				version: 1,
				session_id: "session_fixture",
				operation_id: "turn:1",
				step: number,
				model: "fixture-model",
				system: null,
				input: "Read the report.",
				history: [],
				tools: [tool],
				tool_results,
			}),
		}),
		{ HARNESS_TOKEN: token, OPENAI_API_KEY: "fixture-provider-token" },
	)
	expect(response.status).toBe(200)
	return decodeResponse(await response.text())
}

const example = (answer) => {
	vi.stubGlobal("crypto", { subtle: { timingSafeEqual } })
	const requests = []
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url, init) => {
			const request = JSON.parse(init.body)
			requests.push(request)
			return answer(request, url)
		}),
	)
	return { requests, step }
}

afterEach(() => vi.unstubAllGlobals())

const driverExample = (answer, execute = vi.fn()) => {
	const { requests } = example(answer)
	const rows = new Map()
	const input = {
		harness: "custom",
		operationId: "turn:1",
		turn: 1,
		provider: "fixture",
		modelId: "fixture-model",
		system: null,
		text: "Read the report.",
		unpublishedOperationIds: [],
	}
	const options = {
		ctx: {
			id: { name: "sess_fixture" },
			storage: {
				setAlarm: async () => {},
				sync: async () => {},
				kv: { get: (key) => rows.get(key), put: (key, value) => rows.set(key, value) },
			},
		},
		first: input,
		tools: { list: async () => [tool], call: execute },
		endpoint: "https://harness.example.test/step",
		token,
		history: () => [],
		restoreWorkspace: vi.fn(),
		send: (url, init) =>
			worker.fetch(new Request(url, init), {
				HARNESS_TOKEN: token,
				OPENAI_API_KEY: "fixture-provider-token",
			}),
	}
	const signal = new AbortController().signal
	return { requests, execute, settle: () => openCustomHarness(options).settle(input, signal) }
}

it.each([429, 500, 302])(
	"returns a provider HTTP %i failure while cleanup is pending",
	async (status) => {
		const cancel = Promise.withResolvers()
		const cleanup = Promise.withResolvers()
		const abort = new AbortController()
		const { requests, step } = example(
			() =>
				new Response(
					new ReadableStream({
						cancel() {
							cancel.resolve()
							return cleanup.promise
						},
					}),
					{ status },
				),
		)
		const result = step([], 1, abort.signal)
		try {
			await cancel.promise
			abort.abort()
			expect(await result).toMatchObject({ type: "error" })
			expect(requests).toHaveLength(1)
		} finally {
			cleanup.reject(new Error("fixture cleanup failed"))
		}
	},
)

it("advertises v2 only to the host and forwards both kinds of attachments to the model", async () => {
	const { requests } = example((_, url) => {
		expect(url).toBe("https://api.openai.com/v1/responses")
		return Response.json({
			status: "completed",
			output: [
				{ type: "message", content: [{ type: "output_text", text: "Read the attachments." }] },
			],
			usage: { input_tokens: 20, output_tokens: 7, input_tokens_details: { cached_tokens: 3 } },
		})
	})
	const url = "https://harness.example.test/step"
	const env = {
		HARNESS_TOKEN: token,
		OPENAI_API_KEY: "fixture-provider-token",
		HARNESS_IMAGE_MODELS: "fixture-model",
	}
	const headers = { authorization: `Bearer ${token}` }
	expect((await worker.fetch(new Request(url), env)).status).toBe(401)
	expect((await worker.fetch(new Request(url, { headers }), {})).status).toBe(401)
	const capabilities = await worker.fetch(new Request(url, { headers }), env)
	expect(await capabilities.json()).toEqual({ versions: [1, 2], image_models: ["fixture-model"] })
	expect(requests).toEqual([])
	const image = { media_type: "image/png", data: "iVBORw==" }
	const attached = { media_type: "image/webp", data: "UklGRg==" }
	const encode = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequestV2))
	const response = await worker.fetch(
		new Request(url, {
			method: "POST",
			headers,
			body: encode({
				version: 2,
				session_id: "session_fixture",
				operation_id: "turn:1",
				step: 2,
				model: "fixture-model",
				system: null,
				input: "Read the report.",
				history: [],
				images: [image],
				tools: [tool],
				tool_results: [{ ...result, content: [{ type: "image", ...attached }] }],
			}),
		}),
		env,
	)
	expect(await response.json()).toMatchObject({
		version: 2,
		type: "reply",
		text: "Read the attachments.",
		usage: { input_tokens: 17, output_tokens: 7, cache_read_input_tokens: 3 },
	})
	expect(requests).toHaveLength(1)
	expect(requests[0]).toEqual({
		model: "fixture-model",
		store: false,
		parallel_tool_calls: false,
		tools: [{ type: "function", ...tool, strict: false }],
		input: [
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Read the report." },
					{ type: "input_image", image_url: "data:image/png;base64,iVBORw==", detail: "auto" },
				],
			},
			{
				type: "function_call",
				call_id: result.id,
				name: tool.name,
				arguments: '{"section":7}',
			},
			{
				type: "function_call_output",
				call_id: result.id,
				output: [
					{ type: "input_text", text: JSON.stringify({ text, is_error: false, truncated: false }) },
					{ type: "input_image", image_url: "data:image/webp;base64,UklGRg==", detail: "auto" },
				],
			},
		],
	})
})

it("stops reading an oversized chunked request before forwarding anything", async () => {
	const { requests } = example(() => providerAnswer("stop", { content: "Must not dispatch." }))
	const cancel = vi.fn()
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(MAX_CUSTOM_HARNESS_V2_REQUEST_BYTES))
			controller.enqueue(new Uint8Array(1))
		},
		cancel,
	})
	const response = await worker.fetch(
		new Request("https://harness.example.test/step", {
			method: "POST",
			body: stream,
			duplex: "half",
			headers: { authorization: `Bearer ${token}` },
		}),
		{ HARNESS_TOKEN: token, OPENAI_API_KEY: "fixture-provider-token" },
	)
	expect(response.status).toBe(413)
	expect(cancel).toHaveBeenCalledOnce()
	expect(requests).toEqual([])
})

it("returns a provider failure for a bodyless response", async () => {
	const { requests, step } = example(() => new Response(null, { status: 429 }))
	expect(await step()).toMatchObject({ type: "error" })
	expect(requests).toHaveLength(1)
})

it("preserves tool result status and text in the original order", async () => {
	const { requests, step } = example(() => providerAnswer("stop", { content: "Done." }))
	const results = [
		{ ...result, id: "success" },
		{ ...result, id: "failure", is_error: true },
		{ ...result, id: "partial", truncated: true },
		{ ...result, id: "partial-failure", is_error: true, truncated: true },
	]
	await expect(step(results, 5)).resolves.toEqual({ version: 1, type: "reply", text: "Done." })
	expect(requests).toHaveLength(1)
	expect(requests[0].messages.slice(1)).toEqual(
		results.flatMap(({ id, name, arguments: args, is_error, truncated }) => [
			{
				role: "assistant",
				tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
			},
			{
				role: "tool",
				tool_call_id: id,
				content: JSON.stringify({ text, is_error, truncated: truncated === true }),
			},
		]),
	)
})

it.each([false, true])(
	"continues an authenticated tool call with partial result %s",
	async (truncated) => {
		const { step } = example(({ messages }) => {
			const latest = messages.at(-1)
			if (latest?.role !== "tool") {
				return providerAnswer("tool_calls", {
					tool_calls: [
						{
							id: result.id,
							type: "function",
							function: { name: tool.name, arguments: JSON.stringify(result.arguments) },
						},
					],
				})
			}
			const report = JSON.parse(latest.content)
			expect(latest.tool_call_id).toBe(result.id)
			expect(report).toEqual({ text, is_error: false, truncated })
			return providerAnswer("stop", {
				content: report.truncated ? "Request the rest of the report." : "The report is complete.",
			})
		})
		await expect(step()).resolves.toEqual({
			version: 1,
			type: "tool_call",
			id: result.id,
			name: tool.name,
			arguments: result.arguments,
		})
		await expect(step([truncated ? { ...result, truncated } : result], 2)).resolves.toEqual({
			version: 1,
			type: "reply",
			text: truncated ? "Request the rest of the report." : "The report is complete.",
		})
	},
)

const withinLimit = "a".repeat(MAX_MESSAGE_TEXT_LENGTH - 2)
const highAtLimit = withinLimit + "a"
it.each([
	["short multiline text", "First line.\nSecond line. 📎", "First line.\nSecond line. 📎"],
	["a pair ending at the limit", withinLimit + "📎", withinLimit + "📎"],
	["a pair crossing the limit", highAtLimit + "📎", highAtLimit],
	["more text following an exact pair", withinLimit + "📎 and more", withinLimit + "📎"],
	["an exact ASCII reply", highAtLimit + "a", highAtLimit + "a"],
	["an unpaired high surrogate", "Keep this.\uD800tail", "Keep this."],
	["an unpaired low surrogate", "Keep this.\uDC00tail", "Keep this."],
	["an unpaired high surrogate at the limit", highAtLimit + "\uD800x", highAtLimit],
])("emits the well-formed bounded prefix of %s", async (_name, content, expected) => {
	const { step } = example(() => providerAnswer("stop", { content }))
	const reply = await step()
	expect(reply).toEqual({
		version: 1,
		type: "reply",
		text: expected,
		...(content === expected ? {} : { truncated: true }),
	})
	expect(reply.text.isWellFormed()).toBe(true)
	expect(reply.text.length).toBeLessThanOrEqual(MAX_MESSAGE_TEXT_LENGTH)
})

it("decodes the endpoint error for an empty provider reply", async () => {
	const { step } = example(() => Response.json({ choices: [] }))
	await expect(step()).resolves.toEqual({ version: 1, type: "error" })
})

it("rejects an endpoint reply whose text is not a string", () => {
	expect(() => decodeResponse(JSON.stringify({ version: 1, type: "reply", text: 123 }))).toThrow(
		"Expected string",
	)
})

const measured = {
	prompt_tokens: 12,
	completion_tokens: 3,
	prompt_tokens_details: { cached_tokens: 2 },
}
const counted = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 2 }

it.each([
	["measured", measured, { ...counted, endpoint_reported_usage: counted }],
	["missing", undefined, { input_tokens: 0, output_tokens: 0 }],
])(
	"preserves %s terminal token usage through the driver and replay",
	async (_label, usage, expected) => {
		const { requests, execute, settle } = driverExample(() =>
			providerAnswer("stop", { content: "Done." }, usage),
		)
		const settled = await settle()
		expect(settled).toEqual({
			ok: true,
			reply: { thinking: null, text: "Done.", stop_reason: { type: "end_turn" }, ...expected },
		})
		expect(await settle()).toEqual(settled)
		expect(requests).toHaveLength(1)
		expect(execute).not.toHaveBeenCalled()
	},
)

const completedCall = {
	id: "generated-call",
	type: "function",
	function: { name: tool.name, arguments: '{"section":7}' },
}
const completedTool = {
	version: 1,
	type: "tool_call",
	id: completedCall.id,
	name: tool.name,
	arguments: { section: 7 },
}
it("reports only the terminal call's usage after a tool step and replays both exactly once", async () => {
	const execute = vi.fn(async () => ({
		kind: "result",
		result: { content: [{ type: "text", text: "Report read." }], isError: false },
	}))
	const { requests, settle } = driverExample(
		({ messages }) =>
			messages.at(-1)?.role === "tool"
				? providerAnswer("stop", { content: "The report is ready." }, measured)
				: providerAnswer(
						"tool_calls",
						{ tool_calls: [completedCall] },
						{ prompt_tokens: 30, completion_tokens: 6 },
					),
		execute,
	)
	const settled = await settle()
	expect(settled).toMatchObject({
		ok: true,
		reply: { text: "The report is ready.", stop_reason: { type: "end_turn" }, ...counted },
	})
	expect(await settle()).toEqual(settled)
	expect(requests).toHaveLength(2)
	expect(requests[1].messages.at(-1)).toMatchObject({
		role: "tool",
		tool_call_id: completedCall.id,
	})
	expect(execute).toHaveBeenCalledOnce()
})

it.each([
	[
		"zero counts",
		{ prompt_tokens: 0, completion_tokens: 0 },
		{ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
	],
	[
		"missing cache details",
		{ prompt_tokens: 12, completion_tokens: 3 },
		{ input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0 },
	],
	[
		"null cached count",
		{ ...measured, prompt_tokens_details: { cached_tokens: null } },
		{ input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0 },
	],
	[
		"counts at the protocol limit",
		{
			prompt_tokens: 200_000_000,
			completion_tokens: 100_000_000,
			prompt_tokens_details: { cached_tokens: 100_000_000 },
		},
		{ input_tokens: 100_000_000, output_tokens: 100_000_000, cache_read_input_tokens: 100_000_000 },
	],
	["missing completion count", { prompt_tokens: 12 }, undefined],
	["out-of-range uncached input", { ...measured, prompt_tokens: 100_000_003 }, undefined],
	["out-of-range output", { ...measured, completion_tokens: 100_000_001 }, undefined],
	[
		"out-of-range cache reads",
		{
			...measured,
			prompt_tokens: 100_000_001,
			prompt_tokens_details: { cached_tokens: 100_000_001 },
		},
		undefined,
	],
	[
		"cache larger than prompt",
		{ ...measured, prompt_tokens_details: { cached_tokens: 13 } },
		undefined,
	],
	["fractional input", { ...measured, prompt_tokens: 1.5 }, undefined],
	["negative output", { ...measured, completion_tokens: -1 }, undefined],
	["non-integer cache", { ...measured, prompt_tokens_details: { cached_tokens: "2" } }, undefined],
	["malformed cache details", { ...measured, prompt_tokens_details: [] }, undefined],
])("keeps terminal replies usable with %s", async (_label, usage, expected) => {
	const { step } = example(() => providerAnswer("stop", { content: "Done." }, usage))
	expect(await step()).toEqual({
		version: 1,
		type: "reply",
		text: "Done.",
		...(expected === undefined ? {} : { usage: expected }),
	})
})

const completionError = { version: 1, type: "error" }
const argsAtLimit = {
	section: "x".repeat(MAX_CUSTOM_HARNESS_TOOL_ARGUMENT_LENGTH - '{"section":""}'.length),
}
const exactCall = { ...completedCall.function, arguments: JSON.stringify(argsAtLimit) }

it.each([
	[
		"length",
		{ content: "Incomplete answer." },
		{
			text: "Incomplete answer.",
			truncated: true,
			stop_reason: { type: "end_turn" },
		},
	],
	[
		"stop",
		{ refusal: "I cannot perform this request." },
		{
			text: "I cannot perform this request.",
			stop_reason: { type: "refusal" },
		},
	],
	[
		"length",
		{ refusal: "I cannot perform this request.", content: "Discarded partial reply." },
		{
			text: "I cannot perform this request.",
			stop_reason: { type: "refusal" },
		},
	],
])(
	"settles the provider %s outcome through the real BYOH driver",
	async (reason, message, expected) => {
		const { requests, execute, settle } = driverExample(() =>
			providerAnswer(reason, message, measured),
		)
		const settled = await settle()
		expect(settled).toMatchObject({ ok: true, reply: { ...expected, ...counted } })
		if (expected.stop_reason.type === "refusal") {
			expect(settled.reply).not.toHaveProperty("truncated")
		}
		expect(await settle()).toEqual(settled)
		expect(requests).toHaveLength(1)
		expect(execute).not.toHaveBeenCalled()
	},
)

it.each([
	["stop", { content: "Matching text." }, { version: 1, type: "reply", text: "Matching text." }],
	["stop", { content: "" }, { version: 1, type: "reply", text: "" }],
	[
		"length",
		{ content: "Matching text." },
		{ version: 1, type: "reply", text: "Matching text.", truncated: true },
	],
	[
		"content_filter",
		{ content: "Do not publish filtered text." },
		{
			version: 1,
			type: "reply",
			text: "The model refused to complete the request.",
			stop_reason: "refusal",
		},
	],
	[undefined, { content: "Matching text." }, completionError],
	["unknown", { content: "Matching text." }, completionError],
	["stop", { content: "Matching text.", tool_calls: [completedCall] }, completionError],
	["tool_calls", { tool_calls: [completedCall] }, completedTool],
	["length", { tool_calls: [completedCall] }, completionError],
	["tool_calls", { tool_calls: [completedCall, completedCall] }, completionError],
	["tool_calls", { tool_calls: [{ ...completedCall, id: "" }] }, completionError],
	[
		"tool_calls",
		{
			tool_calls: [{ ...completedCall, function: { ...completedCall.function, name: "bad name" } }],
		},
		completionError,
	],
	[
		"tool_calls",
		{
			tool_calls: [
				{ ...completedCall, function: { ...completedCall.function, name: "unknown_tool" } },
			],
		},
		completionError,
	],
	[
		"tool_calls",
		{
			tool_calls: [
				{
					...completedCall,
					function: { ...completedCall.function, arguments: '{"section":1e999}' },
				},
			],
		},
		completionError,
	],
	[
		"tool_calls",
		{ tool_calls: [{ ...completedCall, function: exactCall }] },
		{ ...completedTool, arguments: argsAtLimit },
	],
	[
		"tool_calls",
		{
			tool_calls: [
				{
					...completedCall,
					function: {
						...exactCall,
						arguments: JSON.stringify({ section: argsAtLimit.section + "x" }),
					},
				},
			],
		},
		completionError,
	],
	[
		"tool_calls",
		{
			tool_calls: [{ ...completedCall, function: { ...completedCall.function, arguments: "[]" } }],
		},
		completionError,
	],
])(
	"checks %s completion against the version 1 response contract",
	async (reason, message, expected) => {
		const { step } = example(() => providerAnswer(reason, message))
		await expect(step()).resolves.toEqual(expected)
	},
)
