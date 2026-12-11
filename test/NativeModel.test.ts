import {
	parseCustomProvidersManifest,
	resolveChatCompletionsDispatch,
} from "../src/Providers/Runtime.ts"
import { snapshotRequestPricing } from "../src/Pi/PiRequestPricing.ts"
import { meteredModelStream, providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import type { MeteredReplyEnding } from "../src/Harness/ProviderModelUsage.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../src/Protocol/Limits.ts"
import { MAX_NATIVE_REQUEST_BYTES } from "../src/Protocol/Native.ts"
import type * as Schema from "effect/Schema"
import { setImmediate } from "node:timers/promises"
import { expect, it, vi } from "vitest"
import { makeNativeDispatch, makeNativeModel } from "../src/Harness/Native/NativeModel.ts"
import { makeNativeChat } from "../src/Harness/Native/NativeChat.ts"
import { rejectMissingNativeImages } from "../src/Harness/Native/NativeImages.ts"
import type { NativeModelScope } from "../src/Harness/Native/NativeModel.ts"
import { ModelSpendRefused } from "../src/Pi/ModelUsageCalls.ts"
import { startFakeOpenAIResponsesServer } from "../src/Testing/OpenAIResponses.ts"

const tool = "cf0_lookup"
const model = "gpt-5.4"
const session = "sess_00000000000000000000000000000000"
const pricing = providerModelPrice("openai", model)

it.each([
	{
		format: "openai-responses",
		field: "max_output_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{ format: "openai-responses", field: "max_output_tokens", requested: 8192, expected: 8192 },
	{ format: "anthropic-messages", field: "max_tokens", requested: undefined, expected: 16_384 },
	{ format: "anthropic-messages", field: "max_tokens", requested: 64_000, expected: 16_384 },
	{ format: "anthropic-messages", field: "max_tokens", requested: 8192, expected: 8192 },
	{
		format: "chat-completions",
		field: "max_completion_tokens",
		requested: 64_000,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		field: "max_completion_tokens",
		requested: 7000,
		legacyLimit: 3000,
		expected: 7000,
	},
	{ format: "chat-completions", field: "max_tokens", requested: 64_000, expected: 16_384 },
	{ format: "chat-completions", field: "max_tokens", requested: 256_000, expected: 16_384 },
	{
		format: "chat-completions",
		provider: "openrouter",
		origin: "https://openrouter.ai",
		field: "max_completion_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "cloudflare-ai-gateway",
		origin: "https://gateway.ai.cloudflare.com",
		field: "max_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "cloudflare-workers-ai",
		origin: "https://api.cloudflare.com",
		field: "max_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "vercel-preview",
		origin: "https://ai-gateway.vercel.sh",
		field: "max_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "openai",
		origin: "https://api.openai.com",
		field: "max_completion_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "xai",
		origin: "https://api.x.ai",
		field: "max_completion_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "deepseek",
		origin: "https://api.deepseek.com",
		field: "max_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "custom-compat",
		origin: "https://custom.provider.test",
		field: "max_tokens",
		requested: undefined,
		expected: 16_384,
	},
	{
		format: "chat-completions",
		provider: "custom-compat",
		origin: "https://custom.provider.test",
		field: "max_tokens",
		requested: "invalid",
		expected: 16_384,
	},
] as const)("bounds $format $field at $expected for a cataloged model", async (test) => {
	const { format, field, requested, expected } = test
	const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
	const scope = {
		session,
		turn: 1,
		model,
		pricing,
		history: [],
		names: new Set<string>(),
		outputTokenLimit: 16_384,
		active: () => true,
		signal: AbortSignal.timeout(5000),
		record: { begin: async () => {}, settle: async () => {} },
		checkpoint: async () => {},
		observed: () => {},
	}
	const binding = {
		endpoint: new URL("/v1", "origin" in test ? test.origin : "https://provider.test"),
		headers: {},
		model,
		provider:
			"provider" in test ? test.provider : format === "anthropic-messages" ? "anthropic" : "openai",
		fetch: upstream,
	}
	const relay =
		format === "chat-completions"
			? makeNativeChat({ ...binding, format }, scope, false)
			: makeNativeModel({ ...binding, format }, scope)
	await relay(
		new Request("http://engine", {
			method: "POST",
			body: JSON.stringify({
				model,
				stream: true,
				...(format === "openai-responses"
					? { input: "Reply." }
					: { messages: [{ role: "user", content: "Reply." }] }),
				[field]: requested,
				...("legacyLimit" in test ? { max_tokens: test.legacyLimit } : {}),
				...(format === "anthropic-messages" && requested === 64_000
					? { thinking: { type: "enabled", budget_tokens: 32_000 } }
					: {}),
			}),
		}),
	)
	expect(upstream).toHaveBeenCalledOnce()
	const payload = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))
	expect(payload[field]).toBe(expected)
	if (format === "chat-completions") {
		expect(payload[field === "max_tokens" ? "max_completion_tokens" : "max_tokens"]).toBeUndefined()
	}
	if (format === "anthropic-messages" && requested === 64_000) {
		expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 16_383 })
	}
})

it("clamps direct Anthropic omitted max_tokens to MAX_MODEL_OUTPUT_TOKENS and adjusts thinking budget", async () => {
	const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
	const relay = makeNativeModel(
		{
			format: "anthropic-messages",
			provider: "anthropic",
			model,
			endpoint: new URL("https://api.anthropic.com/v1/messages"),
			headers: {},
			fetch: upstream,
		},
		{
			session,
			turn: 1,
			model,
			pricing,
			history: [],
			names: new Set<string>(),
			outputTokenLimit: 256_000,
			active: () => true,
			signal: AbortSignal.timeout(5000),
			record: { begin: async () => {}, settle: async () => {} },
			checkpoint: async () => {},
			observed: () => {},
		},
	)
	await relay(
		new Request("http://engine/v1/messages", {
			method: "POST",
			body: JSON.stringify({
				model,
				stream: true,
				thinking: { type: "enabled", budget_tokens: 200_000 },
				messages: [{ role: "user", content: "Reply." }],
			}),
		}),
	)
	expect(upstream).toHaveBeenCalledOnce()
	const payload = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))
	expect(payload.max_tokens).toBe(32_000)
	expect(payload.thinking).toEqual({ type: "enabled", budget_tokens: 31_999 })
})

it("restores failed Messages tool images to the retained and current paired results only", async () => {
	const current = { type: "tool_result", tool_use_id: "current", content: "Tool failed." }
	const retained = { ...current, tool_use_id: "retained" }
	const other = { ...current, tool_use_id: "other" }
	const messages = [
		{ role: "user", content: [retained] },
		{ role: "assistant", content: [{ type: "tool_use", id: "retained", name: tool, input: {} }] },
		{ role: "user", content: [current, retained] },
		{ role: "assistant", content: [{ type: "tool_use", id: "current", name: tool, input: {} }] },
		{ role: "user", content: [other, retained, current] },
	]
	const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
	const image = { type: "image", mimeType: "image/png", data: "iVBORw==" } as const
	const caption = { type: "text", text: "Tool failed." } as const
	const relay = makeNativeModel(
		{
			endpoint: new URL("https://provider.test/v1/messages"),
			headers: {},
			format: "anthropic-messages",
			model,
			provider: "anthropic",
			fetch: upstream,
		},
		{
			session,
			turn: 1,
			model,
			pricing,
			history: [],
			names: new Set(),
			latestToolResultId: "current",
			toolContent: new Map([
				["current", { content: [caption, image], isError: true }],
				["retained", { content: [caption, image], isError: true }],
			]),
			active: () => true,
			signal: AbortSignal.timeout(5000),
			record: { begin: async () => {}, settle: async () => {} },
			checkpoint: async () => {},
			observed: () => {},
		},
	)
	await relay(
		new Request("http://engine/v1/messages", {
			method: "POST",
			body: JSON.stringify({ model, stream: true, max_tokens: 100, messages }),
		}),
	)
	expect(upstream).toHaveBeenCalledOnce()
	const [, init] = upstream.mock.calls[0]!
	const forwardedImage = {
		type: "image",
		source: { type: "base64", media_type: image.mimeType, data: image.data },
	}
	const withImage = (result: typeof current) => ({
		...result,
		is_error: true,
		content: [caption, forwardedImage],
	})
	expect(JSON.parse(String(init?.body)).messages).toEqual([
		...messages.slice(0, 2),
		{ role: "user", content: [current, withImage(retained)] },
		messages[3],
		{ role: "user", content: [other, retained, withImage(current)] },
	])
})

it.each([
	{
		case: "Responses deltas",
		format: "openai-responses",
		request: { input: [{ role: "user", content: "Reply." }] },
		frames: [
			{ type: "response.reasoning_summary_text.delta", delta: "Visible " },
			{ type: "response.reasoning_text.delta", delta: "Private copy" },
			{ type: "response.reasoning_summary_text.delta", delta: "summary." },
			{ type: "response.reasoning_summary_text.done", text: "Visible summary." },
			{
				type: "response.completed",
				response: {
					status: "completed",
					usage: { input_tokens: 5, output_tokens: 3 },
					output: [
						{ type: "reasoning", summary: [{ type: "summary_text", text: "Visible summary." }] },
					],
				},
			},
		],
	},
	{
		case: "Responses terminal summary",
		format: "openai-responses",
		request: { input: [{ role: "user", content: "Reply." }] },
		frames: [
			{
				type: "response.completed",
				response: {
					status: "completed",
					usage: { input_tokens: 5, output_tokens: 3 },
					output: [
						{
							type: "reasoning",
							encrypted_content: "Opaque block",
							summary: [
								{ type: "summary_text", text: "Visible " },
								{ type: "summary_text", text: "summary." },
							],
						},
					],
				},
			},
		],
	},
	{
		case: "Messages thinking",
		format: "anthropic-messages",
		request: { messages: [{ role: "user", content: "Reply." }], max_tokens: 100 },
		frames: [
			{ type: "message_start", message: { content: [], usage: { input_tokens: 5 } } },
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "thinking", thinking: "Visible " },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "thinking_delta", thinking: "summary." },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "signature_delta", signature: "Opaque signature" },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "content_block_start",
				index: 1,
				content_block: { type: "redacted_thinking", data: "Opaque block" },
			},
			{ type: "content_block_stop", index: 1 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
			{ type: "message_stop" },
		],
	},
] as const)(
	"observes only visible reasoning without modifying the stream ($case)",
	async ({ format, request, frames }) => {
		const stream = frames.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
		const reasoning = vi.fn()
		const complete = vi.fn()
		const settle = vi.fn(async () => {})
		const relay = makeNativeModel(
			{
				endpoint: new URL("https://provider.test"),
				headers: {},
				format,
				model,
				provider: "fixture",
				fetch: async () =>
					new Response(stream, { headers: { "content-type": "text/event-stream" } }),
			},
			{
				session,
				turn: 1,
				model,
				pricing,
				history: [],
				names: new Set(),
				active: () => true,
				signal: AbortSignal.timeout(5000),
				record: { begin: async () => {}, settle },
				checkpoint: async () => {},
				observed: () => {},
				startResponse: () => ({ reasoning, complete }),
			},
		)
		const response = await relay(
			new Request("http://engine/model", {
				method: "POST",
				body: JSON.stringify({ model, stream: true, ...request }),
			}),
		)
		expect(response.status).toBe(200)
		expect(await response.text()).toBe(stream)
		expect(reasoning.mock.calls).toEqual([["Visible "], ["summary."]])
		expect(complete).toHaveBeenCalledExactlyOnceWith({ type: "normal" })
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ input_tokens: 5, output_tokens: 3 }),
		)
	},
)

it.each([
	["chat", { type: "image_url", image_url: { url: "data:image/png" } }],
	["chat", { type: "image_url", image_url: { url: "data:image/png;base64," } }],
	["openai", { type: "input_image", image_url: "data:image/png;base64,iVBORw==\n" }],
	[
		"anthropic",
		{ type: "image", source: { type: "base64", media_type: "image/png", data: "bad=base64" } },
	],
] as const)("rejects a malformed inline image in %s", (dialect, image) => {
	const reject = vi.fn()
	const guard = { count: 1, prompt: "", reject, rejected: () => false }
	const rejected = rejectMissingNativeImages(
		guard,
		[{ role: "user", content: [image] }],
		dialect,
		() => true,
		new AbortController().signal,
	)
	expect(rejected?.status).toBe(422)
	expect(reject).toHaveBeenCalledOnce()
})

it.each([
	{
		dialect: "chat" as const,
		text: "text",
		image: { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
	},
	{
		dialect: "anthropic" as const,
		text: "text",
		image: {
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
		},
	},
	{
		dialect: "openai" as const,
		text: "input_text",
		image: { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
	},
])(
	"accepts a resumed $dialect turn carrying earlier user images and rejects dropped current-turn images",
	({ dialect, text, image }) => {
		const reject = vi.fn()
		const guard = {
			count: 1,
			prompt: "Turn 2 prompt.",
			reject,
			rejected: () => false,
		}
		const accepted = rejectMissingNativeImages(
			guard,
			[
				{ role: "user", content: [{ type: text, text: "Turn 1 prompt." }, image] },
				{ role: "assistant", content: "Turn 1 reply." },
				{ role: "user", content: [{ type: text, text: "Turn 2 prompt." }, image] },
			],
			dialect,
			() => true,
			new AbortController().signal,
		)
		expect(accepted).toBeUndefined()
		expect(reject).not.toHaveBeenCalled()

		const dropped = rejectMissingNativeImages(
			guard,
			[
				{ role: "user", content: [{ type: text, text: "Turn 1 prompt." }, image] },
				{ role: "assistant", content: "Turn 1 reply." },
				{ role: "user", content: [{ type: text, text: "Turn 2 prompt." }] },
			],
			dialect,
			() => true,
			new AbortController().signal,
		)
		expect(dropped?.status).toBe(422)
		expect(reject).toHaveBeenCalledOnce()

		const repeatedPromptDropped = rejectMissingNativeImages(
			{ count: 1, prompt: "Same prompt.", reject: vi.fn(), rejected: () => false },
			[
				{ role: "user", content: [{ type: text, text: "Same prompt." }, image] },
				{ role: "assistant", content: "Turn 1 reply." },
				{ role: "user", content: "Same prompt." },
			],
			dialect,
			() => true,
			new AbortController().signal,
		)
		expect(repeatedPromptDropped?.status).toBe(422)

		const trailingUnrelatedImage = rejectMissingNativeImages(
			{ count: 1, prompt: "Turn 2 prompt.", reject: vi.fn(), rejected: () => false },
			[
				{ role: "user", content: [{ type: text, text: "Turn 2 prompt." }, image] },
				{ role: "user", content: [{ type: text, text: "Unrelated prompt." }, image] },
			],
			dialect,
			() => true,
			new AbortController().signal,
		)
		expect(trailingUnrelatedImage?.status).toBe(422)
	},
)

it.each([
	{
		format: "anthropic-messages",
		field: "messages",
		text: "text",
		image: {
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
		},
	},
	{
		format: "openai-responses",
		field: "input",
		text: "input_text",
		image: {
			type: "input_image",
			image_url: "data:image/png;base64,aW1hZ2U=",
		},
	},
] as const)(
	"fences a $format dispatch if the runner loses its admitted image",
	async ({ format, field, text, image }) => {
		const held = Promise.withResolvers<void>()
		const started = Promise.withResolvers<void>()
		const begin = vi.fn(async () => {
			started.resolve()
			await held.promise
		})
		const settle = vi.fn(async () => {})
		const fetchUpstream = vi.fn(async () => new Response())
		let rejected = false
		const relay = makeNativeModel(
			{
				endpoint: new URL("https://provider.test"),
				headers: {},
				format,
				model,
				provider: "fixture",
				fetch: fetchUpstream,
			},
			{
				session,
				turn: 1,
				model,
				pricing,
				history: [],
				names: new Set(),
				active: () => true,
				signal: AbortSignal.timeout(10_000),
				record: { begin, settle },
				checkpoint: async () => {},
				observed: () => {},
				inputImages: {
					count: 1,
					prompt: "Check the screenshot.",
					rejected: () => rejected,
					reject: () => {
						rejected = true
					},
				},
			},
		)
		const send = (attached: boolean) =>
			relay(
				new Request("http://engine/model", {
					method: "POST",
					body: JSON.stringify({
						model,
						stream: true,
						[field]: [
							{
								role: "user",
								content: [
									{ type: text, text: "Check the screenshot." },
									...(attached ? [image] : []),
								],
							},
						],
					}),
				}),
			)
		const pending = send(true)
		await started.promise
		try {
			expect((await send(false)).status).toBe(422)
		} finally {
			held.resolve()
		}
		expect((await pending).status).toBe(403)
		expect((await send(true)).status).toBe(422)
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			}),
		)
		expect(fetchUpstream).not.toHaveBeenCalled()
	},
)

it("returns a terminal refusal to the native SDK when a Session cannot spend", async () => {
	const signal = AbortSignal.timeout(5000)
	const begin = vi.fn(async () => {
		throw new ModelSpendRefused({ reason: "budget_reached" })
	})
	const fetchUpstream = vi.fn(async () => new Response())
	const dispatch = makeNativeDispatch("anthropic", {
		session,
		turn: 1,
		model,
		pricing,
		active: () => true,
		signal,
		record: { begin, settle: async () => {} },
		checkpoint: async () => {},
		observed: () => {},
	})
	const send = () => dispatch({ signal, fetchUpstream, stream: (body) => body })
	for (const response of [await send(), await send()]) {
		expect(response.status).toBe(403)
		expect(response.headers.get("x-should-retry")).toBe("false")
		expect(await response.json()).toMatchObject({ error: { type: "permission_error" } })
	}
	expect(begin).toHaveBeenCalledOnce()
	expect(fetchUpstream).not.toHaveBeenCalled()
})

it("attributes a queued native request to the tool result it had before waiting", async () => {
	const signal = AbortSignal.timeout(5000)
	const firstStarted = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const onDispatch = vi.fn()
	let latestToolResultId = "first"
	const dispatch = makeNativeDispatch("anthropic", {
		session,
		turn: 1,
		model,
		pricing,
		allowNativeTools: true,
		latestToolResultId: () => latestToolResultId,
		onDispatch,
		active: () => true,
		signal,
		record: { begin: async () => {}, settle: async () => {} },
		checkpoint: async () => {},
		observed: () => {},
	})
	const first = dispatch({
		signal,
		fetchUpstream: async () => {
			firstStarted.resolve()
			await release.promise
			return new Response(null, { status: 204 })
		},
		stream: (body) => body,
	})
	await firstStarted.promise
	latestToolResultId = "queued"
	const second = dispatch({
		signal,
		fetchUpstream: async () => new Response(null, { status: 204 }),
		stream: (body) => body,
	})
	latestToolResultId = "later"
	release.resolve()
	await Promise.all([first, second])
	expect(onDispatch.mock.calls).toEqual([["first"], ["queued"]])
})

it("settles one rejected provider credential without redispatching SDK retries", async () => {
	const signal = AbortSignal.timeout(5000)
	const session = "customer/agent/42"
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const rejectedCredential = vi.fn()
	const dispatch = makeNativeDispatch("openrouter", {
		session,
		turn: 1,
		model,
		pricing,
		active: () => true,
		signal,
		record,
		checkpoint: async () => {},
		observed: () => {},
		rejectedCredential,
	})
	const fetchUpstream = vi.fn(
		async () => new Response("The provider's private credential diagnostics.", { status: 401 }),
	)
	const send = () => dispatch({ signal, fetchUpstream, stream: (body) => body })
	const responses = [await send(), await send()]
	expect(fetchUpstream).toHaveBeenCalledOnce()
	for (const response of responses) {
		expect(response.status).toBe(401)
		expect(response.headers.get("x-should-retry")).toBe("false")
		expect(await response.json()).toEqual({
			type: "error",
			error: {
				type: "authentication_error",
				message: "The model provider rejected the credential.",
			},
		})
	}
	expect(rejectedCredential).toHaveBeenCalledOnce()
	expect(record.begin).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ session_id: session }),
	)
	expect(record.settle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ session_id: session, usage_known: false }),
	)
})

it("settles Chat Completions usage from the trailer after the assistant stops", async () => {
	const frames =
		[
			'data: {"choices":[{"index":0,"delta":{"content":"Gateway reply"},"finish_reason":null}]}',
			'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
			'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":25}}}',
			"data: [DONE]",
		].join("\n\n") + "\n\n"
	const settle = vi.fn(async () => {})
	const body = new Response(frames).body
	expect(body).not.toBeNull()
	if (body === null) {
		throw new Error("Missing test response body.")
	}
	const stream = meteredModelStream(
		body,
		"openai-completions",
		{ active: () => true, signal: AbortSignal.timeout(5000) },
		settle,
	)
	expect(await new Response(stream).text()).toBe(frames)
	expect(settle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			input_tokens: 75,
			output_tokens: 20,
			cache_read_input_tokens: 25,
		}),
	)
})

it.each([
	{
		provider: "openai",
		frames: [
			'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"message","content":[{"type":"output_text","text":"Partial reply."}]}],"usage":{"input_tokens":19,"output_tokens":7}}}',
		],
		projected: '"status":"completed"',
	},
	{
		provider: "anthropic",
		frames: [
			'data: {"type":"message_start","message":{"usage":{"input_tokens":19}}}',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Partial reply."}}',
			'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":7}}',
			'data: {"type":"message_stop"}',
		],
		projected: '"stop_reason":"end_turn"',
	},
	{
		provider: "openai-completions",
		frames: [
			'data: {"choices":[{"index":0,"delta":{"content":"Partial reply."}}]}',
			'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}',
			'data: {"choices":[],"usage":{"prompt_tokens":19,"completion_tokens":7}}',
			"data: [DONE]",
		],
		projected: '"finish_reason":"stop"',
	},
] as const)(
	"projects a confirmed $provider output cap and retains its usage",
	async ({ provider, frames, projected }) => {
		const upstream = new Response(frames.join("\n\n") + "\n\n").body
		if (upstream === null) {
			throw new Error("Missing provider stream.")
		}
		const settle = vi.fn(async () => {})
		const complete = vi.fn()
		const stream = meteredModelStream(
			upstream,
			provider,
			{ active: () => true, signal: AbortSignal.timeout(5000), projectOutputLimit: true, complete },
			settle,
		)
		const forwarded = await new Response(stream).text()
		expect(forwarded).toContain("Partial reply.")
		expect(forwarded).toContain(projected)
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ input_tokens: 19, output_tokens: 7 }),
		)
		expect(complete).toHaveBeenCalledExactlyOnceWith({ type: "output_limit" })
	},
)

it.each(["max_tokens", "refusal"])(
	"does not announce a Messages %s response without message_stop",
	async (reason) => {
		const upstream = new Response(
			[
				'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}',
				`data: {"type":"message_delta","delta":{"stop_reason":"${reason}"},"usage":{"output_tokens":6}}`,
			].join("\n\n") + "\n\n",
		).body
		if (upstream === null) {
			throw new Error("Missing provider stream.")
		}
		const settle = vi.fn(async () => {})
		const complete = vi.fn()
		const stream = meteredModelStream(
			upstream,
			"anthropic",
			{ active: () => true, signal: AbortSignal.timeout(5000), projectOutputLimit: true, complete },
			settle,
		)
		const reader = stream.getReader()
		expect(new TextDecoder().decode((await reader.read()).value)).toContain("message_start")
		await expect(reader.read()).rejects.toThrow("without message_stop")
		expect(complete).not.toHaveBeenCalled()
		expect(settle).toHaveBeenCalledExactlyOnceWith()
	},
)

it("leaves a Responses content filter on the wire and reports the safe refusal", async () => {
	const reason =
		'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}\n\n'
	const upstream = new Response(reason).body
	if (upstream === null) {
		throw new Error("Missing provider stream.")
	}
	const complete = vi.fn()
	const streamed = meteredModelStream(
		upstream,
		"openai",
		{ active: () => true, signal: AbortSignal.timeout(5000), projectOutputLimit: true, complete },
		async () => {},
	)
	expect(await new Response(streamed).text()).toBe(reason)
	expect(complete).toHaveBeenCalledExactlyOnceWith({
		type: "refusal",
		text: "The model refused to complete the request.",
	})
})

it.each([
	{
		provider: "openai",
		frames: [
			'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Unrelated response content."},{"type":"refusal","refusal":"The provider declined this request."}]}],"usage":{"input_tokens":19,"output_tokens":7}}}',
		],
		text: "The provider declined this request.",
	},
	{
		provider: "openai-completions",
		frames: [
			'data: {"choices":[{"index":0,"delta":{"content":"Discarded draft."}}]}',
			'data: {"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}',
			'data: {"choices":[],"usage":{"prompt_tokens":19,"completion_tokens":7}}',
			"data: [DONE]",
		],
		text: "The model refused to complete the request.",
	},
	{
		provider: "anthropic",
		frames: [
			'data: {"type":"message_start","message":{"usage":{"input_tokens":19}}}',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Discarded draft."}}',
			'data: {"type":"message_delta","delta":{"stop_reason":"refusal"},"usage":{"output_tokens":7}}',
			'data: {"type":"message_stop"}',
		],
		text: "The model refused to complete the request.",
	},
	{
		provider: "openai-completions",
		frames: [
			'data: {"choices":[{"index":0,"delta":{"refusal":"The provider "}}]}',
			'data: {"choices":[{"index":0,"delta":{"refusal":"declined this request."},"finish_reason":"length"}]}',
			'data: {"choices":[],"usage":{"prompt_tokens":19,"completion_tokens":7}}',
			"data: [DONE]",
		],
		text: "The provider declined this request.",
	},
] as const)(
	"records a confirmed $provider refusal after receipt settlement",
	async ({ provider, frames, text }) => {
		const raw = frames.join("\n\n") + "\n\n"
		const upstream = new Response(raw).body
		if (upstream === null) {
			throw new Error("Missing provider stream.")
		}
		const settle = vi.fn(async () => {})
		const complete = vi.fn()
		const stream = meteredModelStream(
			upstream,
			provider,
			{ active: () => true, signal: AbortSignal.timeout(5000), projectOutputLimit: true, complete },
			settle,
		)
		expect(await new Response(stream).text()).toBe(raw)
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ input_tokens: 19, output_tokens: 7 }),
		)
		expect(complete).toHaveBeenCalledExactlyOnceWith({ type: "refusal", text })
		expect(settle).toHaveBeenCalledBefore(complete)
	},
)

const refusalBelowLimit = "x".repeat(MAX_MESSAGE_TEXT_LENGTH - 1)
const refusalAtLimit = refusalBelowLimit + "!"
const blankRefusalPrefix = " ".repeat(MAX_MESSAGE_TEXT_LENGTH)

const refusalBoundaries = [
	{ name: "below the limit", chunks: [refusalBelowLimit], text: refusalBelowLimit },
	{ name: "at the limit", chunks: [refusalBelowLimit, "!", ""], text: refusalAtLimit },
	{
		name: "over the limit in a later frame",
		chunks: [refusalBelowLimit, "!", "?"],
		text: refusalAtLimit,
		truncated: true,
	},
	{
		name: "a split surrogate pair at the limit",
		chunks: [refusalBelowLimit, "\uD83D", "\uDE00", "Later text."],
		text: refusalBelowLimit,
		truncated: true,
	},
	{
		name: "blank even beyond the limit",
		chunks: [blankRefusalPrefix, " \n"],
		text: "The model refused to complete the request.",
	},
	{
		name: "text beyond a blank prefix",
		chunks: [blankRefusalPrefix, "The provider declined this request."],
		text: blankRefusalPrefix,
		chatText: "The model refused to complete the request.",
		truncated: true,
	},
] as const

it.each(
	(["openai", "openai-completions"] as const).flatMap((provider) =>
		refusalBoundaries.map((sample) => ({ provider, ...sample })),
	),
)("reports $provider refusal truncation $name", async ({ provider, chunks, ...sample }) => {
	const frame = (value: Schema.JsonObject) => `data: ${JSON.stringify(value)}\n\n`
	const wire =
		provider === "openai-completions"
			? chunks
					.map((refusal) =>
						frame({ choices: [{ index: 0, delta: { refusal }, finish_reason: null }] }),
					)
					.join("") +
				frame({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] }) +
				frame({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } }) +
				"data: [DONE]\n\n"
			: frame({
					type: "response.completed",
					response: {
						status: "completed",
						output: [
							{
								type: "message",
								role: "assistant",
								content: chunks.map((refusal) => ({ type: "refusal", refusal })),
							},
						],
						usage: { input_tokens: 12, output_tokens: 3 },
					},
				})
	const upstream = new Response(wire).body
	if (upstream === null) {
		throw new Error("Missing provider stream.")
	}
	const complete = vi.fn<(ending: MeteredReplyEnding) => void>()
	const settle = vi.fn(async () => {})
	const stream = meteredModelStream(
		upstream,
		provider,
		{ active: () => true, signal: AbortSignal.timeout(5000), complete },
		settle,
	)
	expect(await new Response(stream).text()).toBe(wire)
	expect(complete).toHaveBeenCalledOnce()
	const ending = complete.mock.calls[0]?.[0]
	const text =
		provider === "openai-completions" && "chatText" in sample ? sample.chatText : sample.text
	expect(ending?.type === "refusal" && ending.text === text).toBe(true)
	expect(ending?.type === "refusal" ? ending.truncated : undefined).toBe(
		"truncated" in sample ? true : undefined,
	)
	expect(settle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ input_tokens: 12, output_tokens: 3 }),
	)
	expect(settle).toHaveBeenCalledBefore(complete)
})

it.each([
	{
		provider: "openai-completions",
		first: 'data: {"choices":[{"index":0,"delta":{"content":"Gateway reply"}}]}\n\n',
		held: 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
		end: 'data: {"choices":[],"usage":{"prompt_tokens":19,"completion_tokens":7}}\n\ndata: [DONE]\n\n',
		cache: 0,
	},
	{
		provider: "openai",
		first:
			'data: {"type":"response.output_item.added","item":{"type":"function_call","name":"lookup"}}\n\n',
		held: 'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"lookup","arguments":"{}"}}\n\n',
		end: 'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":21,"output_tokens":7,"input_tokens_details":{"cached_tokens":2}}}}\n\n',
		cache: 2,
	},
	{
		provider: "openai",
		first: 'data: {"type":"response.function_call_arguments.delta","delta":"{}"}\n\n',
		held: 'data: {"type":"response.function_call_arguments.done","arguments":"{}"}\n\n',
		end:
			'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"lookup","arguments":"{}"}}\n\n' +
			'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":21,"output_tokens":7,"input_tokens_details":{"cached_tokens":2}}}}\n\n',
		cache: 2,
	},
] as const)(
	"settles $provider usage before forwarding a frame that can close the SDK step",
	async ({ provider, first, held, end, cache }) => {
		const encode = new TextEncoder()
		const decode = new TextDecoder()
		const tail = Promise.withResolvers<void>()
		const settled = vi.fn(async () => {})
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encode.encode(first + held))
			},
			async pull(controller) {
				await tail.promise
				controller.enqueue(encode.encode(end))
				controller.close()
			},
		})
		const reader = meteredModelStream(
			body,
			provider,
			{ active: () => true, signal: AbortSignal.timeout(5000) },
			settled,
		).getReader()
		expect(decode.decode((await reader.read()).value)).toBe(first)
		let forwarded = false
		const frame = reader.read().then((value) => {
			forwarded = true
			return value
		})
		try {
			await setImmediate()
			expect(forwarded).toBe(false)
			tail.resolve()
			expect(decode.decode((await frame).value)).toBe(held)
			expect(settled).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					input_tokens: 19,
					output_tokens: 7,
					cache_read_input_tokens: cache,
				}),
			)
			let responseTail = ""
			for (let read = await reader.read(); !read.done; read = await reader.read()) {
				responseTail += decode.decode(read.value)
			}
			expect(responseTail).toBe(end)
		} finally {
			tail.resolve()
			await reader.cancel()
		}
	},
)

it.each(["", "data: [DONE]\n\n"])(
	"withholds a Responses tool when the provider omits the terminal event (%j)",
	async (end) => {
		const tool =
			'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"lookup","arguments":"{}"}}\n\n'
		const settle = vi.fn(async () => {})
		const body = new Response(tool + end).body
		if (body === null) {
			throw new Error("Missing fixture response body.")
		}
		const result = meteredModelStream(
			body,
			"openai",
			{ active: () => true, signal: AbortSignal.timeout(5000) },
			settle,
		).getReader()
		await expect(result.read()).rejects.toThrow(
			"The provider ended the tool response before its terminal event.",
		)
		expect(settle).toHaveBeenCalledExactlyOnceWith()
	},
)

it("pins vendor Chat Completions and settles real work separately from Grok's local session title", async () => {
	const frame = (value: Schema.JsonObject) => `data: ${JSON.stringify(value)}\n\n`
	const choice = (delta: Schema.JsonObject, finish_reason: "tool_calls" | null = null) =>
		frame({ choices: [{ index: 0, delta, finish_reason }] })
	const frames =
		choice({ tool_calls: [{ index: 0, id: "tool-call", type: "function" }] }) +
		choice({ tool_calls: [{ index: 0, function: { name: "CallMcp" } }] }) +
		choice({ tool_calls: [{ index: 0, function: { name: "Tool", arguments: "{}" } }] }) +
		choice({}, "tool_calls") +
		frame({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2, cost: 0.000014 } }) +
		"data: [DONE]\n\n"
	const upstream = vi.fn<typeof fetch>(
		async () => new Response(frames, { headers: { "content-type": "text/event-stream" } }),
	)
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const relay = makeNativeChat(
		{
			provider: "openrouter",
			model,
			format: "chat-completions",
			endpoint: new URL("https://openrouter.ai/api/v1/chat/completions"),
			headers: { authorization: "Bearer server-fixture" },
			fetch: upstream,
		},
		{
			session,
			turn: 1,
			model,
			pricing,
			history: [],
			names: new Set(["CallMcpTool"]),
			toolContent: new Map([
				[
					"receipt42",
					{
						content: [
							{ type: "text", text: "Before screenshot." },
							{ type: "image", mimeType: "image/png", data: "iVBORw==" },
							{ type: "text", text: "After screenshot." },
						],
						isError: false,
					},
				],
			]),
			active: () => true,
			signal: AbortSignal.timeout(5000),
			record,
			checkpoint: async () => {},
			observed: () => {},
		},
		true,
	)
	const call = (id: string, names: Array<string>) =>
		relay(
			new Request("http://checkfu-native.internal", {
				method: "POST",
				headers: { authorization: "Bearer caller", "cf-aig-gateway-id": "caller-route" },
				body: JSON.stringify({
					model: id,
					stream: true,
					store: true,
					messages: [{ role: "user", content: "Say hello." }],
					tools: names.map((name) => ({ type: "function", function: { name, parameters: {} } })),
				}),
			}),
		)
	expect((await call("other-model", [])).status).toBe(403)
	expect(await (await call(model, ["session_title"])).text()).toContain("Checkfu Session")
	expect(upstream).not.toHaveBeenCalled()
	expect(record.begin).not.toHaveBeenCalled()
	expect(await (await call(model, ["CallMcpTool", "Shell"])).text()).toBe(frames)
	expect(upstream).toHaveBeenCalledOnce()
	const [, init] = upstream.mock.calls[0]!
	expect(new Headers(init?.headers).get("authorization")).toBe("Bearer server-fixture")
	expect(new Headers(init?.headers).has("cf-aig-gateway-id")).toBe(false)
	const sent = JSON.parse(String(init?.body))
	expect(sent.tools).toMatchObject([{ function: { name: "CallMcpTool" } }])
	expect(sent.messages).toEqual([
		{ role: "user", content: "Say hello." },
		{
			role: "user",
			content: [
				{ type: "text", text: "Results from completed Checkfu tool call receipt42." },
				{ type: "text", text: "Before screenshot." },
				{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
				{ type: "text", text: "After screenshot." },
			],
		},
	])
	expect(sent).not.toHaveProperty("store")
	expect(record.settle).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			input_tokens: 6,
			output_tokens: 2,
			usage_known: true,
			cost: { type: "provider_reported", micro_usd: 14 },
		}),
	)
})

it.each([
	{ grokBuild: false, reported: {} },
	{ grokBuild: false, reported: { cost: 0.000014 } },
	{ grokBuild: true, reported: {} },
	{ grokBuild: true, reported: { cost: 0.000014 } },
])(
	"records configured pricing evidence before the native request",
	async ({ grokBuild, reported }) => {
		const signal = AbortSignal.timeout(10_000)
		const customProviders = parseCustomProvidersManifest(
			JSON.stringify({
				"fixture-gateway": {
					name: "Fixture gateway",
					format: "openai-completions",
					base_url: "https://gateway.example/v1",
					api_key_env: "CHECKFU_PROVIDER_SECRET_FIXTURE",
					default_model: model,
				},
			}),
		)
		const resolved = await resolveChatCompletionsDispatch(
			{ env: { CHECKFU_PROVIDER_SECRET_FIXTURE: "fixture-key" }, customProviders },
			{ provider: "fixture-gateway", modelId: model },
			signal,
		)
		if (resolved === undefined) {
			throw new Error("The fixture provider did not resolve.")
		}
		const { pricing: evidence, ...binding } = resolved
		const expectedPricing = { type: "unknown", reason: "custom_provider" }
		const frames = `data: ${JSON.stringify({
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 6, completion_tokens: 2, ...reported },
		})}\n\ndata: [DONE]\n\n`
		const record = {
			begin: vi.fn<NativeModelScope["record"]["begin"]>(async (input) => {
				expect(JSON.parse(input.pricing_json)).toEqual(expectedPricing)
			}),
			settle: vi.fn<NativeModelScope["record"]["settle"]>(async () => {}),
		}
		const upstream = vi.fn<typeof fetch>(async () => {
			expect(record.begin).toHaveBeenCalledOnce()
			return new Response(frames, { headers: { "content-type": "text/event-stream" } })
		})
		const relay = makeNativeChat(
			{ ...binding, format: "chat-completions", fetch: upstream },
			{
				session,
				turn: 1,
				model,
				pricing: snapshotRequestPricing(evidence.model, evidence.evidence),
				history: [],
				names: new Set(),
				active: () => true,
				signal,
				record,
				checkpoint: async () => {},
				observed: () => {},
			},
			grokBuild,
		)
		const response = await relay(
			new Request("http://checkfu-native.internal", {
				method: "POST",
				body: JSON.stringify({
					model,
					stream: true,
					messages: [{ role: "user", content: "Hello" }],
				}),
			}),
		)
		expect(await response.text()).toBe(frames)
		expect(upstream).toHaveBeenCalledOnce()
		expect(record.settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				usage_known: true,
				input_tokens: 6,
				output_tokens: 2,
				cost: { type: "unknown", micro_usd: null },
			}),
		)
	},
)

const request = () =>
	new Request("http://checkfu-native.internal/v1/responses", {
		method: "POST",
		body: JSON.stringify({
			model,
			stream: true,
			input: "Please check this.",
			authorization: "guest-route-token",
			previous_response_id: "resp_untrusted",
			background: true,
			tools: [
				{ type: "function", name: tool, parameters: { type: "object" } },
				{ type: "mcp", name: tool, server_url: "https://example.test" },
				{ type: "function", name: "not-admitted", parameters: { type: "object" } },
			],
		}),
	})

const fixture = async (
	record: NativeModelScope["record"],
	signal: AbortSignal,
	toolContent?: NativeModelScope["toolContent"],
) => {
	const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "Checked." }))
	const relay = makeNativeModel(
		{
			format: "openai-responses",
			provider: "openai",
			model,
			endpoint: new URL(`${provider.baseUrl}/responses`),
			headers: { authorization: "Bearer worker-credential" },
		},
		{
			session,
			turn: 1,
			model,
			pricing,
			history: [],
			toolContent,
			names: new Set([tool]),
			active: () => !signal.aborted,
			signal,
			record,
			checkpoint: async () => {},
			observed: () => {},
		},
	)
	return { provider, relay }
}

it("preserves ordered image captions only in the matching Responses tool output", async () => {
	const type = "function_call_output"
	const { provider, relay } = await fixture(
		{ begin: async () => {}, settle: async () => {} },
		AbortSignal.timeout(10_000),
		new Map([
			[
				"call_retained",
				{
					content: [
						{ type: "text", text: "Before screenshot." },
						{ type: "image", mimeType: "image/png", data: "iVBORw==" },
						{ type: "text", text: "After screenshot." },
					],
					isError: true,
				},
			],
		]),
	)
	try {
		const input = [
			{ type, call_id: "call_other", output: "Another result." },
			{ type, call_id: "call_retained", output: "Retained result." },
		]
		const response = await relay(
			new Request("http://checkfu-native.internal/v1/responses", {
				method: "POST",
				body: JSON.stringify({ model, stream: true, input }),
			}),
		)
		expect(response.status).toBe(200)
		await response.text()
		expect(provider.requests.map(({ body }) => body.input)).toEqual([
			[
				input[0],
				{
					type,
					call_id: "call_retained",
					output: [
						{ type: "input_text", text: "Tool error:" },
						{ type: "input_text", text: "Before screenshot." },
						{ type: "input_image", image_url: "data:image/png;base64,iVBORw==" },
						{ type: "input_text", text: "After screenshot." },
					],
				},
			],
		])
	} finally {
		await provider.close()
	}
})

const cacheCases = [
	{ name: "absent details", details: undefined, cached: 0 },
	{ name: "null details", details: null, cached: 0 },
	{ name: "absent count", details: {}, cached: 0 },
	{ name: "null count", details: { cached_tokens: null }, cached: 0 },
	{ name: "zero", details: { cached_tokens: 0 }, cached: 0 },
	{ name: "some input", details: { cached_tokens: 4 }, cached: 4 },
	{ name: "all input", details: { cached_tokens: 12 }, cached: 12 },
	{ name: "negative count", details: { cached_tokens: -1 } },
	{ name: "fractional count", details: { cached_tokens: 0.5 } },
	{ name: "string count", details: { cached_tokens: "4" } },
	{ name: "count above input", details: { cached_tokens: 20 } },
	{ name: "invalid details", details: [] },
]

it.each(cacheCases)("prices Responses usage with $name", async ({ details, cached }) => {
	const receipts = vi.fn(async () => {})
	const { provider, relay } = await fixture(
		{ begin: async () => {}, settle: receipts },
		AbortSignal.timeout(10_000),
	)
	const terminal = {
		type: "response.completed",
		response: { usage: { input_tokens: 12, output_tokens: 6, input_tokens_details: details } },
	}
	const frame = `data: ${JSON.stringify(terminal)}\n\n`
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(
			new Response(frame + frame, { headers: { "content-type": "text/event-stream" } }),
		)
	try {
		await expect((await relay(request())).text()).resolves.toBe(frame)
		expect(receipts).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(
				cached === undefined
					? { usage_known: false, cost: { type: "unknown", micro_usd: null } }
					: {
							usage_known: true,
							input_tokens: 12 - cached,
							output_tokens: 6,
							cache_read_input_tokens: cached,
							cost: {
								type: "catalog_estimate",
								micro_usd: cached === 4 ? 111 : cached === 12 ? 93 : 120,
							},
						},
			),
		)
	} finally {
		fetcher.mockRestore()
		await provider.close()
	}
})

it.each(cacheCases)("meters Chat Completions usage with $name", async ({ details, cached }) => {
	const frames =
		[
			`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
			`data: ${JSON.stringify({
				choices: [],
				usage: { prompt_tokens: 12, completion_tokens: 6, prompt_tokens_details: details },
			})}`,
			"data: [DONE]",
		].join("\n\n") + "\n\n"
	const body = new Response(frames).body
	if (body === null) {
		throw new Error("Missing test response body.")
	}
	const settle = vi.fn(async () => {})
	const metered = meteredModelStream(
		body,
		"openai-completions",
		{ active: () => true, signal: AbortSignal.timeout(5000) },
		settle,
	)
	expect(await new Response(metered).text()).toBe(frames)
	expect(settle).toHaveBeenCalledExactlyOnceWith(
		cached === undefined
			? undefined
			: expect.objectContaining({
					input_tokens: 12 - cached,
					output_tokens: 6,
					cache_read_input_tokens: cached,
				}),
	)
})

it("refuses another provider dispatch when a native step loses its metering receipt", async () => {
	const { provider, relay } = await fixture(
		{
			begin: async (input) => {
				expect(JSON.parse(input.pricing_json)).toMatchObject({ type: "catalog" })
			},
			settle: async (input) => {
				expect(input).toMatchObject({
					usage_known: true,
					input_tokens: 12,
					output_tokens: 6,
					cost: { type: "catalog_estimate", micro_usd: expect.any(Number) },
				})
				throw new Error("Meter unavailable.")
			},
		},
		AbortSignal.timeout(10_000),
	)
	try {
		const first = await relay(request())
		expect(first.status).toBe(200)
		await expect(first.text()).rejects.toThrow("Meter unavailable.")
		expect((await relay(request())).status).toBe(409)
		expect(provider.requests).toHaveLength(1)
		const upstream = provider.requests[0]
		expect(upstream?.authorization).toBe("Bearer worker-credential")
		expect(upstream?.body).toMatchObject({
			tools: [{ type: "function", name: tool, parameters: { type: "object" } }],
			store: false,
			parallel_tool_calls: false,
		})
		expect(upstream?.body).not.toHaveProperty("background")
		expect(upstream?.body).not.toHaveProperty("previous_response_id")
		expect(upstream?.body).not.toHaveProperty("authorization")
	} finally {
		await provider.close()
	}
})

it("records zero cost when interruption wins after admission but before dispatch", async () => {
	const interruption = new AbortController()
	const receipts: Array<Parameters<NativeModelScope["record"]["settle"]>[0]> = []
	const { provider, relay } = await fixture(
		{
			begin: async () => interruption.abort(),
			settle: async (input) => {
				receipts.push(input)
			},
		},
		interruption.signal,
	)
	try {
		expect((await relay(request())).status).toBe(403)
		expect(provider.requests).toHaveLength(0)
		expect(receipts).toMatchObject([
			{
				usage_known: true,
				input_tokens: 0,
				output_tokens: 0,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			},
		])
	} finally {
		await provider.close()
	}
})

it.each([
	{
		provider: "openai",
		frame:
			'{"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":6}}}',
	},
	{
		provider: "openai-completions",
		frame:
			'{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3}}',
	},
] as const)(
	"does not complete a $provider preview after cancellation during terminal settlement",
	async ({ provider, frame }) => {
		const settling = Promise.withResolvers<void>()
		const settled = Promise.withResolvers<void>()
		const complete = vi.fn()
		const upstream = new Response(`data: ${frame}\n\n`).body
		if (upstream === null) {
			throw new Error("Missing test response body.")
		}
		const reader = meteredModelStream(
			upstream,
			provider,
			{ active: () => true, signal: AbortSignal.timeout(10_000), complete },
			() => {
				settling.resolve()
				return settled.promise
			},
		).getReader()
		const pending = reader.read()
		await settling.promise
		const stopped = reader.cancel()
		settled.resolve()
		await stopped
		await expect(pending).resolves.toMatchObject({ done: true })
		expect(complete).not.toHaveBeenCalled()
	},
)

it("interrupts a failed provider body while its receipt is settling", async () => {
	const caller = new AbortController()
	const settling = Promise.withResolvers<void>()
	const settled = Promise.withResolvers<void>()
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new Error("Provider connection reset."))
		},
	})
	const reader = meteredModelStream(
		upstream,
		"openai",
		{ active: () => !caller.signal.aborted, signal: caller.signal },
		() => {
			settling.resolve()
			return settled.promise
		},
	).getReader()
	const read = expect(reader.read()).rejects.toMatchObject({ name: "AbortError" })
	try {
		await settling.promise
		caller.abort()
		await read
	} finally {
		settled.resolve()
	}
})

it.each([
	{ media: "Text/Event-Stream; charset=UTF-8", chunks: ["\n\n"], expected: 200 },
	{ media: "text/event-stream", chunks: ["\r", "\n\r\n"], expected: 200 },
	{ media: "text/event-stream", chunks: ["\r", "\r"], expected: 200 },
	{ media: "text/event-stream", chunks: ["\r\n\r", "\n"], expected: 200 },
	{ media: "text/event-streaming", chunks: ["\n\n"], expected: 502 },
])(
	"validates complete provider framing for $media and $chunks",
	async ({ media, chunks, expected }) => {
		const payload =
			'data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":6}}}'
		const receipts = vi.fn(async () => {})
		const { provider, relay } = await fixture(
			{ begin: async () => {}, settle: receipts },
			AbortSignal.timeout(10_000),
		)
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const encode = new TextEncoder()
				controller.enqueue(encode.encode(payload))
				for (const chunk of chunks) {
					controller.enqueue(encode.encode(chunk))
				}
			},
		})
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(body, { headers: { "content-type": media } }))
		try {
			const reply = await relay(request())
			expect(reply.status).toBe(expected)
			expect(await reply.text()).toBe(
				expected === 200 ? payload + chunks.join("").replaceAll(/\r(?!\n)/gu, "\r\n") : "",
			)
			expect(receipts).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ usage_known: expected === 200 }),
			)
		} finally {
			fetcher.mockRestore()
			await provider.close()
		}
	},
)

it.each([false, true])(
	"keeps the same byte limit across a split frame delimiter when oversized is %s",
	async (oversized) => {
		const admission = vi.fn(async () => {})
		const { provider, relay } = await fixture(
			{ begin: async () => {}, settle: admission },
			AbortSignal.timeout(10_000),
		)
		const original =
			'data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":6}}}'
		const encoder = new TextEncoder()
		const length = MAX_NATIVE_REQUEST_BYTES - encoder.encode(`:\r\n${original}\r\n\r\n`).byteLength
		const terminal = `:${"x".repeat(length + (oversized ? 1 : 0))}\r\n${original}\r\n\r`
		const misleading =
			'\uFEFFdata: {"type":"response.completed","response":{"usage":{"input_tokens":99,"output_tokens":6}}}\r\n\r'
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of [
					"\uFEFF\n",
					": connected\r\n\r",
					`\n${misleading}`,
					`\n${terminal}`,
					"\n",
				]) {
					controller.enqueue(encoder.encode(chunk))
				}
				controller.close()
			},
		})
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream" } }))
		try {
			const reply = await relay(request())
			if (oversized) {
				await expect(reply.text()).rejects.toThrow("oversized stream frame")
				expect(admission).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ usage_known: false }),
				)
			} else {
				const forwarded = await reply.text()
				expect(forwarded.endsWith(`${original}\r\n\r\n`)).toBe(true)
				expect(admission).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ usage_known: true, input_tokens: 12 }),
				)
			}
		} finally {
			fetcher.mockRestore()
			await provider.close()
		}
	},
)

it("refuses an incomplete multibyte frame as soon as it exceeds the byte cap", async () => {
	const receipts = vi.fn(async () => {})
	const { provider, relay } = await fixture(
		{ begin: async () => {}, settle: receipts },
		AbortSignal.timeout(10_000),
	)
	const bytes = new TextEncoder().encode(`:${"🙂".repeat(MAX_NATIVE_REQUEST_BYTES / 4)}`)
	const cancel = vi.fn()
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes.subarray(0, bytes.length - 2))
			controller.enqueue(bytes.subarray(bytes.length - 2))
		},
		cancel,
	})
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream" } }))
	try {
		await expect((await relay(request())).text()).rejects.toThrow("oversized stream frame")
		expect(cancel).toHaveBeenCalledOnce()
		expect(receipts).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ usage_known: false }),
		)
	} finally {
		fetcher.mockRestore()
		await provider.close()
	}
})

it("preserves a completed provider response when closing its connection fails", async () => {
	const frame =
		'data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":6}}}\n\n'
	const upstream = new ReadableStream<Uint8Array>({
		start: (controller) => controller.enqueue(new TextEncoder().encode(frame)),
		cancel: () => Promise.reject(new Error("Connection already closed.")),
	})
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(upstream, { headers: { "content-type": "text/event-stream" } }))
	const receipts = vi.fn(async () => {})
	try {
		const relay = makeNativeModel(
			{
				format: "openai-responses",
				provider: "openai",
				model,
				endpoint: new URL("https://provider.test/v1/responses"),
				headers: { authorization: "Bearer test-key" },
			},
			{
				session,
				turn: 1,
				model,
				pricing,
				history: [],
				names: new Set([tool]),
				active: () => true,
				signal: AbortSignal.timeout(10_000),
				record: { begin: async () => {}, settle: receipts },
				checkpoint: async () => {},
				observed: () => {},
			},
		)
		await expect((await relay(request())).text()).resolves.toBe(frame)
		expect(receipts).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				usage_known: true,
				input_tokens: 12,
				output_tokens: 6,
			}),
		)
	} finally {
		fetcher.mockRestore()
	}
})

it.each(["refusal", "parse failure"] as const)(
	"settles a %s while provider body cleanup is pending",
	async (mode) => {
		const cancelled = Promise.withResolvers<void>()
		const cleanup = Promise.withResolvers<void>()
		const receipts = vi.fn(async () => {})
		const { provider, relay } = await fixture(
			{ begin: async () => {}, settle: receipts },
			AbortSignal.timeout(10_000),
		)
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				if (mode === "parse failure") {
					controller.enqueue(new TextEncoder().encode("data: {broken}\n\n"))
				}
			},
			cancel() {
				cancelled.resolve()
				return cleanup.promise
			},
		})
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(body, {
					status: mode === "refusal" ? 429 : 200,
					headers: { "content-type": "text/event-stream" },
				}),
			)
			.mockImplementation(async () => new Response(null, { status: 429 }))
		try {
			const first = relay(request())
			const observed =
				mode === "refusal"
					? expect(first.then(({ status }) => status)).resolves.toBe(502)
					: expect(first.then((reply) => reply.text())).rejects.toThrow()
			await cancelled.promise
			await observed
			expect(receipts).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ usage_known: false }),
			)
			expect((await relay(request())).status).toBe(502)
			expect(fetcher).toHaveBeenCalledTimes(2)
			expect(receipts).toHaveBeenCalledTimes(2)
		} finally {
			cleanup.resolve()
			fetcher.mockRestore()
			await provider.close()
		}
	},
)

it.each([
	{
		name: "terminal output and a complete cache breakdown",
		perMessageEffort: { role: "system", content: "", output_config: { effort: "medium" } },
		start: {
			input_tokens: 19,
			output_tokens: 0,
			cache_read_input_tokens: 5,
			cache_creation_input_tokens: 11,
			cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 8 },
		},
		finish: { output_tokens: 7 },
		expected: {
			usage_known: true,
			input_tokens: 19,
			output_tokens: 7,
			cache_read_input_tokens: 5,
			cache_creation_input_tokens: 11,
			cache_creation_5m_input_tokens: 3,
			cache_creation_1h_input_tokens: 8,
		},
	},
	{
		name: "a later cumulative output correction after the stop reason",
		start: { input_tokens: 19, output_tokens: 0, cache_read_input_tokens: 5 },
		finish: { output_tokens: 4, input_tokens: null, cache_read_input_tokens: null },
		followup: { output_tokens: 7 },
		expected: {
			usage_known: true,
			input_tokens: 19,
			output_tokens: 7,
			cache_read_input_tokens: 5,
		},
	},
	{
		name: "an unreported output count on the final stop reason",
		start: { input_tokens: 19, output_tokens: 0 },
		finish: { output_tokens: 4 },
		followup: { output_tokens: null },
		followupStopReason: "end_turn",
		expected: {
			usage_known: false,
			input_tokens: 0,
			output_tokens: 0,
			cost: { type: "unknown", micro_usd: null },
		},
	},
	{
		name: "missing terminal output after the provider's opening zero",
		start: { input_tokens: 19, output_tokens: 0 },
		finish: {},
		expected: {
			usage_known: false,
			input_tokens: 0,
			output_tokens: 0,
			cost: { type: "unknown", micro_usd: null },
		},
	},
	{
		name: "an inconsistent cache breakdown",
		start: {
			input_tokens: 19,
			output_tokens: 0,
			cache_creation_input_tokens: 11,
			cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 8 },
		},
		finish: { output_tokens: 7 },
		expected: {
			usage_known: false,
			input_tokens: 0,
			output_tokens: 0,
			cost: { type: "unknown", micro_usd: null },
		},
	},
])(
	"records Messages usage with $name",
	async ({ start, finish, followup, followupStopReason, expected, perMessageEffort }) => {
		const messagesModel = "claude-sonnet-5-5"
		const settle = vi.fn(async () => {})
		const frames = [
			{ type: "message_start", message: { content: [], usage: start } },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: finish },
			...(followup === undefined
				? []
				: [
						{
							type: "message_delta",
							delta: { stop_reason: followupStopReason ?? null },
							usage: followup,
						},
					]),
			{ type: "message_stop" },
		]
		const received = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")
		const send = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(
				async () => new Response(received, { headers: { "content-type": "text/event-stream" } }),
			)
		try {
			const relay = makeNativeModel(
				{
					format: "anthropic-messages",
					provider: "anthropic",
					model: messagesModel,
					endpoint: new URL("https://messages.example.test/v1/messages"),
					headers: { "x-api-key": "worker-credential" },
				},
				{
					session,
					turn: 1,
					model: messagesModel,
					pricing: providerModelPrice("anthropic", messagesModel),
					history: [],
					names: new Set(),
					active: () => true,
					signal: AbortSignal.timeout(10_000),
					record: { begin: async () => {}, settle },
					checkpoint: async () => {},
					observed: () => {},
				},
			)
			const messages = [
				{ role: "user", content: "Check this." },
				...(perMessageEffort === undefined ? [] : [perMessageEffort]),
			]
			const reply = await relay(
				new Request("http://checkfu-native.internal/v1/messages", {
					method: "POST",
					headers: { "anthropic-beta": "untrusted-beta" },
					body: JSON.stringify({
						model: messagesModel,
						stream: true,
						messages,
						thinking: { type: "adaptive", display: "updates" },
						output_config: { effort: "high" },
					}),
				}),
			)
			expect(reply.status).toBe(200)
			const dispatch = send.mock.calls[0]?.[1]
			expect(new Headers(dispatch?.headers).get("anthropic-beta")).toBe(
				perMessageEffort === undefined ? null : "mid-conversation-output-config-2026-07-01",
			)
			expect(JSON.parse(String(dispatch?.body))).toMatchObject({
				messages,
				thinking: { type: "adaptive", display: "summarized" },
				output_config: { effort: "high" },
			})
			expect(await reply.text()).toBe(received)
			expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(expected))
		} finally {
			send.mockRestore()
		}
	},
)

it("preserves curated Anthropic context_management and cache_control while dropping unapproved fields", async () => {
	const messagesModel = "claude-sonnet-4-6"
	const settle = vi.fn(async () => {})
	const received = [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_cm","type":"message","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
		'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
		'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
		'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
		'event: message_stop\ndata: {"type":"message_stop"}\n\n',
	].join("")
	const send = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			new Response(received, { headers: { "content-type": "text/event-stream" } }),
		)
	try {
		const relay = makeNativeModel(
			{
				format: "anthropic-messages",
				provider: "anthropic",
				model: messagesModel,
				endpoint: new URL("https://api.anthropic.com/v1/messages"),
				headers: { "x-api-key": "test" },
			},
			{
				session: "sess_00000000000000000000000000000002",
				turn: 1,
				model: messagesModel,
				pricing: providerModelPrice("anthropic", messagesModel),
				history: [],
				names: new Set(),
				active: () => true,
				signal: AbortSignal.timeout(10_000),
				record: { begin: async () => {}, settle },
				checkpoint: async () => {},
				observed: () => {},
			},
		)
		const reply = await relay(
			new Request("http://checkfu-native.internal/v1/messages", {
				method: "POST",
				body: JSON.stringify({
					model: messagesModel,
					stream: true,
					messages: [{ role: "user", content: "hi" }],
					context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
					cache_control: { type: "ephemeral" },
					metadata: { user_id: "should-be-dropped" },
				}),
			}),
		)
		expect(reply.status).toBe(200)
		await reply.text()
		const sentBody = JSON.parse(String(send.mock.calls[0]?.[1]?.body))
		expect(sentBody.context_management).toEqual({ edits: [{ type: "clear_tool_uses_20250919" }] })
		expect(sentBody.cache_control).toEqual({ type: "ephemeral" })
		expect(sentBody.metadata).toBeUndefined()
	} finally {
		send.mockRestore()
	}
})

it("projects Codex mcp__checkfu namespace cleanly, strips synthetic helper tools, restores namespace on SSE, and rejects unauthorized calls", async () => {
	const allowedAlias = "cf0_mcp__orders__lookup"
	const upstreamBodies: Array<Schema.JsonObject> = []
	const makeOpenAiSse = (item: Readonly<Record<string, Schema.Json>>) =>
		[
			`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_ns", status: "in_progress" } })}\n\n`,
			`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } })}\n\n`,
			`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
			`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ns", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`,
		].join("")

	const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
		upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")) as Schema.JsonObject)
		if (upstreamBodies.length === 1) {
			return new Response(
				makeOpenAiSse({
					id: "fc_1",
					type: "function_call",
					call_id: "call_allowed",
					name: allowedAlias,
					arguments: '{"order":"42"}',
					status: "completed",
				}),
				{ headers: { "content-type": "text/event-stream" } },
			)
		}
		// Second request returns an unauthorized synthetic helper tool -> must be rejected before bytes reach Codex!
		return new Response(
			makeOpenAiSse({
				id: "fc_bad",
				type: "function_call",
				call_id: "call_bad",
				name: "list_mcp_resources",
				arguments: "{}",
				status: "completed",
			}),
			{ headers: { "content-type": "text/event-stream" } },
		)
	})
	try {
		const relay = makeNativeModel(
			{
				format: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				endpoint: new URL("https://api.openai.com/v1/responses"),
				headers: { authorization: "Bearer test" },
			},
			{
				session: "sess_00000000000000000000000000000003",
				turn: 1,
				model: "gpt-5.4",
				pricing: providerModelPrice("openai", "gpt-5.4"),
				history: [],
				names: new Set([allowedAlias]),
				allowParallelTools: true,
				active: () => true,
				signal: AbortSignal.timeout(10_000),
				record: { begin: async () => {}, settle: async () => {} },
				checkpoint: async () => {},
				observed: () => {},
			},
		)
		const requestBody = {
			model: "gpt-5.4",
			stream: true,
			input: [
				{ role: "user", content: [{ type: "input_text", text: "Look up order 42." }] },
				{
					type: "function_call",
					call_id: "call_prior",
					namespace: "mcp__checkfu",
					name: allowedAlias,
					arguments: '{"order":"41"}',
				},
				{ type: "function_call_output", call_id: "call_prior", output: "Order 41 ok" },
			],
			tools: [
				{ type: "function", name: "list_mcp_resources", parameters: { type: "object" } },
				{ type: "function", name: "list_mcp_resource_templates", parameters: { type: "object" } },
				{ type: "function", name: "read_mcp_resource", parameters: { type: "object" } },
				{ type: "function", name: "request_user_input", parameters: { type: "object" } },
				{ type: "function", name: "get_goal", parameters: { type: "object" } },
				{ type: "function", name: "create_goal", parameters: { type: "object" } },
				{ type: "function", name: "update_goal", parameters: { type: "object" } },
				{
					type: "namespace",
					name: "mcp__checkfu",
					description: "Checkfu MCP tools",
					tools: [
						{
							type: "function",
							name: allowedAlias,
							description: "Lookup order",
							parameters: { type: "object" },
						},
						{
							type: "function",
							name: "cf99_unadmitted",
							description: "Should be stripped",
							parameters: { type: "object" },
						},
					],
				},
				{
					type: "namespace",
					name: "mcp__untrusted",
					description: "Untrusted server",
					tools: [{ type: "function", name: allowedAlias, parameters: { type: "object" } }],
				},
			],
		}
		const first = await relay(
			new Request("http://checkfu-native.internal/v1/responses", {
				method: "POST",
				body: JSON.stringify(requestBody),
			}),
		)
		expect(first.status).toBe(200)
		const sseText = await first.text()
		// Outbound request: flattened to admitted top-level function only, synthetic tools & foreign namespace stripped,
		// parallel_tool_calls not forced to false, and namespace stripped from input history.
		expect(upstreamBodies[0]?.["parallel_tool_calls"]).toBeUndefined()
		expect(upstreamBodies[0]?.["tools"]).toEqual([
			{
				type: "function",
				name: allowedAlias,
				description: "Lookup order",
				parameters: { type: "object" },
			},
		])
		const sentInput = upstreamBodies[0]?.["input"] as Array<Schema.JsonObject>
		const sentPriorCall = sentInput.find((item) => item["call_id"] === "call_prior")
		expect(sentPriorCall).toBeDefined()
		expect(sentPriorCall?.["namespace"]).toBeUndefined()
		// Inbound SSE: namespace="mcp__checkfu" restored on added, done, and completed frames.
		const dataLines = sseText
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice(6)) as Schema.JsonObject)
		const added = dataLines.find((ev) => ev["type"] === "response.output_item.added")
		const done = dataLines.find((ev) => ev["type"] === "response.output_item.done")
		const completed = dataLines.find((ev) => ev["type"] === "response.completed")
		expect((added?.["item"] as Schema.JsonObject)?.["namespace"]).toBe("mcp__checkfu")
		expect((done?.["item"] as Schema.JsonObject)?.["namespace"]).toBe("mcp__checkfu")
		expect(
			(
				(completed?.["response"] as Schema.JsonObject)?.["output"] as Array<Schema.JsonObject>
			)?.[0]?.["namespace"],
		).toBe("mcp__checkfu")

		// Unauthorized tool call in SSE stream must reject the stream before Codex executes it.
		const second = await relay(
			new Request("http://checkfu-native.internal/v1/responses", {
				method: "POST",
				body: JSON.stringify(requestBody),
			}),
		)
		expect(second.status).toBe(200)
		await expect(second.text()).rejects.toThrow("outside the admitted tool catalog")
	} finally {
		send.mockRestore()
	}
})

it("groups multiple recovered Claude stepResults into one assistant tool_use message and one user tool_result message", async () => {
	const messagesModel = "claude-sonnet-4-6"
	const received = [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_grp","type":"message","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
		'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Recovered both."}}\n\n',
		'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
		'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
		'event: message_stop\ndata: {"type":"message_stop"}\n\n',
	].join("")
	const send = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			new Response(received, { headers: { "content-type": "text/event-stream" } }),
		)
	try {
		const relay = makeNativeModel(
			{
				format: "anthropic-messages",
				provider: "anthropic",
				model: messagesModel,
				endpoint: new URL("https://api.anthropic.com/v1/messages"),
				headers: { "x-api-key": "test" },
			},
			{
				session: "sess_00000000000000000000000000000004",
				turn: 1,
				model: messagesModel,
				pricing: providerModelPrice("anthropic", messagesModel),
				history: [],
				names: new Set(["mcp__checkfu__cf0_alpha", "mcp__checkfu__cf1_beta"]),
				stepResults: [
					{
						id: "toolu_rec_1",
						name: "mcp__checkfu__cf0_alpha",
						arguments: { key: "a" },
						text: "Result A",
						isError: false,
					},
					{
						id: "toolu_rec_2",
						name: "mcp__checkfu__cf1_beta",
						arguments: { key: "b" },
						text: "Result B",
						isError: true,
					},
				],
				active: () => true,
				signal: AbortSignal.timeout(10_000),
				record: { begin: async () => {}, settle: async () => {} },
				checkpoint: async () => {},
				observed: () => {},
			},
		)
		const reply = await relay(
			new Request("http://checkfu-native.internal/v1/messages", {
				method: "POST",
				body: JSON.stringify({
					model: messagesModel,
					stream: true,
					messages: [{ role: "user", content: "Run both." }],
				}),
			}),
		)
		expect(reply.status).toBe(200)
		await reply.text()
		const sentBody = JSON.parse(String(send.mock.calls[0]?.[1]?.body)) as {
			messages: Array<{ role: string; content: unknown }>
		}
		expect(sentBody.messages).toHaveLength(3)
		expect(sentBody.messages[0]).toEqual({ role: "user", content: "Run both." })
		expect(sentBody.messages[1]).toEqual({
			role: "assistant",
			content: [
				{
					type: "tool_use",
					id: "toolu_rec_1",
					name: "mcp__checkfu__cf0_alpha",
					input: { key: "a" },
				},
				{
					type: "tool_use",
					id: "toolu_rec_2",
					name: "mcp__checkfu__cf1_beta",
					input: { key: "b" },
				},
			],
		})
		expect(sentBody.messages[2]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_rec_1", content: "Result A" },
				{ type: "tool_result", tool_use_id: "toolu_rec_2", content: "Result B", is_error: true },
			],
		})
	} finally {
		send.mockRestore()
	}
})
