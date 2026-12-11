import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import {
	NATIVE_RELAY_ORIGIN,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPT_HEADER,
	NativeStepResult,
	VendorHarness,
	encodeNativeStepResult,
	nativeStepId,
	nativeStepReceiptToken,
	nativeToolAliases,
	managedStepPrompt,
} from "../src/Protocol/Native.ts"
import type { NativeStepDispatch, NativeStepRequest } from "../src/Protocol/Native.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/Limits.ts"
import { MAX_THINKING_TEXT_LENGTH } from "../src/Protocol/ProtocolSchemas.ts"
import * as Schema from "effect/Schema"
import { assert, expect, it, vi } from "vitest"
import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import {
	NATIVE_ACTIVE_LEASE_CURRENT_KEY,
	isNativeActiveLeaseExpired,
	makeNativeRelay,
	nativeActiveLeaseKey,
	readCurrentNativeActiveLease,
} from "../src/Harness/Native/NativeRelay.ts"
import type { NativeActiveLease } from "../src/Harness/Native/NativeRelay.ts"
import { makeAlternateSession } from "../src/Harness/AlternateSession.ts"
import * as Effect from "effect/Effect"
import { forwardedHarnessEnv, runtimeCaEnv } from "../container/src/HarnessEnv.ts"
import { makeTurnPreviews } from "../src/Harness/TurnPreviews.ts"
import { modelEventId } from "../src/Protocol/PreviewId.ts"

const frame = (value: Schema.JsonObject) => `data: ${JSON.stringify(value)}\n\n`

const memoryKv = () => {
	const values = new Map<string, unknown>()
	return {
		get: <A>(key: string) => values.get(key) as A | undefined,
		put: (key: string, value: unknown) => {
			values.set(key, value)
		},
		delete: (key: string) => values.delete(key),
	}
}

const streamEndings = [
	"marker",
	"terminal EOF",
	"early EOF",
	"partial frame",
	"tool call",
	"refusal",
	"provider error",
	"delta after stop",
	"malformed final choice",
] as const
const providerEndpoint = "https://provider.test/v1/chat/completions"

it.each([
	...streamEndings.map((ending) => ({
		description: ending,
		ending,
		provider: "openrouter",
		endpoint: providerEndpoint,
		...(ending === "marker" ? { effort: "low" as const } : {}),
		expected: ending === "marker" ? { reasoning: { effort: "low" } } : {},
	})),
	...(
		[
			{
				description: "Cloudflare AI Gateway",
				provider: "cloudflare-ai-gateway",
				endpoint: providerEndpoint,
				effort: "xhigh",
				expected: { reasoning_effort: "high" },
			},
			{
				description: "Cloudflare Workers AI",
				provider: "cloudflare-workers-ai",
				endpoint: providerEndpoint,
				effort: "medium",
				expected: { reasoning_effort: "medium" },
			},
			{
				description: "Vercel AI Gateway",
				provider: "configured-gateway",
				endpoint: "https://ai-gateway.vercel.sh/v1/chat/completions",
				effort: "max",
				expected: { reasoning: { effort: "max" } },
			},
			{
				description: "OpenAI Chat Completions",
				provider: "openai",
				endpoint: "https://api.openai.com/v1/chat/completions",
				effort: "max",
				expected: { reasoning_effort: "high" },
			},
			{
				description: "xAI Chat Completions",
				provider: "xai",
				endpoint: "https://api.x.ai/v1/chat/completions",
				effort: "high",
				expected: { reasoning_effort: "high" },
			},
			{
				description: "Google Gemini OpenAI-compatible",
				provider: "custom-gemini",
				endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
				effort: "xhigh",
				expected: { reasoning_effort: "high" },
			},
			{
				description: "DeepSeek Chat Completions",
				provider: "deepseek",
				endpoint: "https://api.deepseek.com/v1/chat/completions",
				effort: "low",
				expected: { reasoning_effort: "low" },
			},
			{
				description: "another compatible gateway",
				provider: "configured-gateway",
				endpoint: providerEndpoint,
				effort: "low",
				expected: {},
			},
		] as const
	).map((route) => ({ ...route, ending: "marker" as const })),
] as const)(
	"matches the native reply preview only after a complete Chat Completions stream ($description)",
	async ({ ending, provider, endpoint, ...route }) => {
		const session = "sess_00000000000000000000000000000000"
		const startedAt = 1000
		const signal = AbortSignal.timeout(10_000)
		const publish = vi.fn()
		const previews = makeTurnPreviews(session, publish)
		const closePreview = previews.start("turn:1", 1, 1, signal)
		const settle = vi.fn(async () => {})
		const relay = makeNativeRelay({
			session,
			storage: {
				kv: memoryKv(),
				sql: { exec: () => [] },
				transactionSync: (action) => action(),
				sync: async () => {},
			},
			record: { begin: async () => {}, settle },
		})
		const text = "The reply is complete."
		const trailingText = " Still writing."
		const boundedThinking = "a".repeat(MAX_THINKING_TEXT_LENGTH - 1)
		const first = frame({
			choices: [
				{
					index: 0,
					delta: {
						content: text,
						reasoning: boundedThinking + "👋one",
						reasoning_content: "Duplicate.",
					},
					finish_reason: null,
				},
			],
		})
		const choice =
			ending === "tool call" ? "tool_calls" : ending === "refusal" ? "content_filter" : "stop"
		const terminal = frame({ choices: [{ index: 0, delta: {}, finish_reason: choice }] })
		const usage = frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } })
		const tool = frame({
			choices: [
				{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "CallMcpTool" } }] } },
			],
		})
		const endings = {
			marker: "data: [DONE]\n\n",
			"terminal EOF": "",
			"early EOF": "",
			"partial frame": 'data: {"choices":[',
			"tool call": "",
			refusal: "data: [DONE]\n\n",
			"provider error": frame({ error: { message: "Provider failed." } }),
			"malformed final choice": frame({ choices: [null] }),
			"delta after stop": frame({
				choices: [{ index: 0, delta: { content: trailingText }, finish_reason: null }],
			}),
		}
		const wire =
			first +
			(ending === "tool call" ? tool : "") +
			(ending === "early EOF" ? "" : terminal + usage) +
			endings[ending]
		const model = "fixture/model"
		const fetchUpstream = vi.fn(
			async (_request: RequestInfo | URL, _init?: RequestInit) =>
				new Response(wire, { headers: { "content-type": "text/event-stream" } }),
		)
		const lease = relay.open({
			step: {
				harness: "grok-build",
				turn: 1,
				model,
				...("effort" in route ? { effort: route.effort } : {}),
				instructions: "",
				input: "Reply.",
				history: [],
				tools: [{ name: "read_note", description: "Read the note.", parameters: {} }],
				results: [],
			},
			storedSession: undefined,
			binding: {
				format: "chat-completions",
				provider,
				model,
				endpoint: new URL(endpoint),
				headers: {},
				fetch: fetchUpstream,
			},
			pricing: providerModelPrice(provider, model),
			signal,
			observed: () => {},
			startPreview: () => previews.response("turn:1", startedAt),
		})
		const attempt = () =>
			relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${lease.token}` },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Reply." }],
						reasoning: { effort: "max" },
						reasoning_effort: "low",
						stream: true,
						...(ending === "tool call"
							? {
									tools: [{ type: "function", function: { name: "CallMcpTool", parameters: {} } }],
								}
							: {}),
					}),
				}),
			)
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		try {
			const result = await attempt()
			expect(result.status).toBe(200)
			const body = fetchUpstream.mock.calls[0]?.[1]?.body
			assert(typeof body === "string")
			const { reasoning, reasoning_effort } = JSON.parse(body)
			expect({ reasoning, reasoning_effort }).toEqual(route.expected)
			if ("effort" in route && Object.keys(route.expected).length === 0) {
				expect(warn).toHaveBeenCalledWith(expect.stringContaining("not supported on chat gateway"))
			} else {
				expect(warn).not.toHaveBeenCalled()
			}
			if (ending === "partial frame") {
				await expect(result.text()).rejects.toThrow("partial stream frame")
			} else {
				await expect(result.text()).resolves.toBe(wire)
			}
			const previewId = modelEventId(session, 1, startedAt, "agent.message")
			const thinkingPreviewId = modelEventId(session, 1, startedAt, "agent.thinking")
			expect(publish).toHaveBeenNthCalledWith(1, {
				request: { turn: 1, segment: 1 },
				offset: 0,
				event: { type: "event_start", event: { type: "agent.message", id: previewId } },
			})
			expect(publish).toHaveBeenCalledWith({
				request: { turn: 1, segment: 1 },
				offset: 0,
				event: { type: "event_start", event: { type: "agent.thinking", id: thinkingPreviewId } },
			})
			const knownUsage = ending !== "partial frame" && ending !== "early EOF"
			expect(settle).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining(
					knownUsage
						? { usage_known: true, input_tokens: 5, output_tokens: 3 }
						: { usage_known: false },
				),
			)
			expect(lease.previewOrigin("A different reply.")).toBeUndefined()
			const matchingText = ending === "delta after stop" ? text + trailingText : text
			expect(lease.previewOrigin(matchingText)).toBe(
				ending === "marker" || ending === "terminal EOF" ? startedAt : undefined,
			)
			expect(lease.thinking()).toBe(
				ending === "marker" || ending === "terminal EOF" ? boundedThinking : undefined,
			)
			if (ending === "refusal") {
				expect(lease.ending()).toEqual({
					type: "refusal",
					text: "The model refused to complete the request.",
				})
				const retry = await attempt()
				expect(retry.status).toBe(400)
				expect(retry.headers.get("x-should-retry")).toBe("false")
				await retry.body?.cancel()
				expect(fetchUpstream).toHaveBeenCalledTimes(1)
			}
		} finally {
			warn.mockRestore()
			lease.close()
			closePreview()
		}
	},
)

it("forwards lazy Antigravity declarations only for a large catalog and rejects unoffered calls", async () => {
	const session = "sess_00000000000000000000000000000000"
	const model = "fixture/model"
	const relay = makeNativeRelay({
		session,
		storage: {
			kv: memoryKv(),
			sql: { exec: () => [] },
			transactionSync: (action) => action(),
			sync: async () => {},
		},
		record: { begin: async () => {}, settle: async () => {} },
	})
	for (const large of [false, true]) {
		const wire =
			frame({
				choices: [
					{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "read_resource" } }] } },
				],
			}) +
			frame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
			"data: [DONE]\n\n"
		const binding = {
			format: "chat-completions" as const,
			provider: "fixture",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: vi.fn(
				async (_request: RequestInfo | URL, _init?: RequestInit) =>
					new Response(wire, { headers: { "content-type": "text/event-stream" } }),
			),
		}
		const lease = relay.open({
			step: {
				harness: "antigravity",
				turn: 1,
				model,
				input: "Read the report.",
				instructions: "",
				history: [],
				results: [],
				tools: [{ name: "read", description: "x".repeat(large ? 32 * 1024 : 1), parameters: {} }],
			},
			storedSession: undefined,
			binding,
			pricing: providerModelPrice(binding.provider, model),
			signal: AbortSignal.timeout(10_000),
			observed: () => {},
		})
		try {
			const dispatch = (names: ReadonlyArray<string>) =>
				relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/model/${lease.token}/v1/chat/completions`, {
						method: "POST",
						body: JSON.stringify({
							model,
							messages: [{ role: "user", content: "Read the report." }],
							stream: true,
							tools: names.map((name) => ({
								type: "function",
								function: { name, parameters: {} },
							})),
						}),
					}),
				)
			const lazy = await dispatch(["read_resource", "call_mcp_tool", "view_file", "list_resources"])
			expect(lazy.status).toBe(200)
			const body = JSON.parse(String(binding.fetch.mock.calls[0]?.[1]?.body)) as {
				readonly tools?: ReadonlyArray<{ readonly function: { readonly name: string } }>
			}
			expect(body.tools?.map(({ function: tool }) => tool.name)).toEqual(
				large ? ["read_resource", "call_mcp_tool"] : undefined,
			)
			if (large) {
				await expect(lazy.text()).resolves.toBe(wire)
			} else {
				await expect(lazy.text()).rejects.toThrow("unavailable tool")
			}

			const eager = await dispatch(["mcp_checkfu_read"])
			expect(eager.status).toBe(200)
			await expect(eager.text()).rejects.toThrow("unavailable tool")
		} finally {
			lease.close()
		}
	}
})

const atLimit = "x".repeat(MAX_MESSAGE_TEXT_LENGTH)

it.each(["codex", "claude-code", "antigravity", "grok-build"] as const)(
	"finishes a %s turn at the shared tool limit without dispatching the next tool",
	async (harness) => {
		const session = "sess_00000000000000000000000000000000"
		const first = {
			harness,
			operationId: "turn:1",
			turn: 1,
			provider: "openrouter",
			modelId: "fixture/model",
			system: null,
			text: "Read the report.",
			unpublishedOperationIds: [],
		}
		const storage = {
			kv: memoryKv(),
			sql: { exec: () => [] },
			transactionSync: <A>(action: () => A) => action(),
			sync: async () => {},
			setAlarm: async () => {},
		}
		const relay = makeNativeRelay({
			session,
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const execute = vi.fn(async () => ({
			kind: "result" as const,
			result: { content: [{ type: "text" as const, text: "Report read." }], isError: false },
		}))
		const send = vi.fn(async ({ results }: NativeStepRequest) => ({
			type: "tool_call" as const,
			id: `read-${results.length + 1}`,
			name: "read",
			arguments: { path: "/report" },
		}))
		const driver = () =>
			openNativeHarness({
				harness,
				binding: {
					format: "chat-completions",
					provider: first.provider,
					model: first.modelId,
					endpoint: new URL(providerEndpoint),
					headers: {},
				},
				pricing: providerModelPrice(first.provider, first.modelId),
				ctx: { id: { name: session }, storage } as unknown as Parameters<
					typeof openNativeHarness
				>[0]["ctx"],
				first,
				tools: {
					list: async () => [
						{ name: "read", description: "Read a report.", parameters: { type: "object" } },
					],
					call: execute,
				},
				send,
				relay,
				history: () => [],
				restoreWorkspace: () => {},
			})
		const signal = AbortSignal.timeout(10_000)
		const outcome = await driver().settle(first, signal)
		expect(outcome).toMatchObject({
			ok: false,
			error: { error_type: "tool_limit", terminal: false },
		})
		expect(await driver().settle(first, signal)).toEqual(outcome)
		expect(send).toHaveBeenCalledTimes(MAX_TOOL_CALLS_PER_TURN + 1)
		expect(execute).toHaveBeenCalledTimes(MAX_TOOL_CALLS_PER_TURN)
	},
)

it.each(
	VendorHarness.literals.flatMap((harness) =>
		(["missing", "remote", "misplaced"] as const).map((invalid) => ({ harness, invalid })),
	),
)(
	"refuses $invalid images on $harness before dispatch and retains the refusal",
	async ({ harness, invalid }) => {
		const session = "sess_00000000000000000000000000000000"
		const image = { media_type: "image/png", data: "aW1hZ2U=" } as const
		const first = {
			harness,
			operationId: "turn:1",
			turn: 1,
			provider: "fixture",
			modelId: "fixture/model",
			system: null,
			text: "Consider my image.",
			images: [image],
			unpublishedOperationIds: [],
		}
		const storage = {
			kv: memoryKv(),
			sql: { exec: () => [] },
			transactionSync: <A>(action: () => A) => action(),
			sync: async () => {},
			setAlarm: async () => {},
		}
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const fetchUpstream = vi.fn(async () => new Response(null, { status: 500 }))
		const relay = makeNativeRelay({ session, storage, record })
		const send = vi.fn(async (step: NativeStepRequest) => {
			expect("images" in step && step.images).toEqual([image])
			const path =
				harness === "grok-build"
					? "/v1/chat/completions"
					: `/model/${encodeURIComponent(step.relayToken)}/v1/chat/completions`
			const call = (body: string | ReadableStream<Uint8Array>) => {
				const init: RequestInit & { readonly duplex: "half" } = {
					method: "POST",
					headers: { authorization: "Bearer " + step.relayToken },
					body,
					duplex: "half",
				}
				return relay.fetch(new Request(NATIVE_RELAY_ORIGIN + path, init))
			}
			const wire = (content: Schema.Json) =>
				JSON.stringify({
					model: first.modelId,
					messages: [{ role: "user", content }],
					stream: true,
				})
			const text = { type: "text", text: managedStepPrompt(step) }
			const admitted = {
				type: "image_url",
				image_url: { url: "data:image/png;base64," + image.data },
			}
			const opened = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const held = call(
				new ReadableStream<Uint8Array>({
					async pull(controller) {
						opened.resolve()
						await release.promise
						controller.enqueue(new TextEncoder().encode(wire([text, admitted])))
						controller.close()
					},
				}),
			)
			await opened.promise
			const remote = {
				type: "image_url",
				image_url: { url: "https://unadmitted.example/image.png" },
			}
			const bad =
				invalid === "missing"
					? [text]
					: invalid === "remote"
						? [text, admitted, remote]
						: [{ ...text, text: "Unrelated prompt text." }, admitted]
			try {
				expect((await call(wire(bad))).status).toBe(422)
			} finally {
				release.resolve()
			}
			expect((await held).status).toBe(422)
			throw new Error("The native runner returned a failed step.")
		})
		const driver = openNativeHarness({
			harness,
			first,
			ctx: { id: { name: session }, storage } as unknown as Parameters<
				typeof openNativeHarness
			>[0]["ctx"],
			relay,
			binding: {
				format: "chat-completions",
				provider: first.provider,
				model: first.modelId,
				endpoint: new URL(providerEndpoint),
				headers: {},
				fetch: fetchUpstream,
			},
			pricing: providerModelPrice(first.provider, first.modelId),
			history: () => [],
			restoreWorkspace: () => {},
			tools: {
				list: async () => [],
				call: async () => {
					throw new Error("No tool was offered.")
				},
			},
			send,
		})
		const signal = AbortSignal.timeout(10_000)
		const outcome = await driver.settle(first, signal)
		expect(outcome).toMatchObject({
			ok: false,
			error: { error_type: "native_harness_image_rejected" },
		})
		expect(await driver.settle(first, signal)).toEqual(outcome)
		expect(send).toHaveBeenCalledOnce()
		expect(fetchUpstream).not.toHaveBeenCalled()
		expect(record.begin).not.toHaveBeenCalled()
		expect(record.settle).not.toHaveBeenCalled()
	},
)

it.each([false, true])(
	"retains a settled refusal without an engine result (truncated: %s)",
	async (truncated) => {
		const session = "sess_00000000000000000000000000000000"
		const first = {
			operationId: "turn:1",
			turn: 1,
			provider: "fixture",
			modelId: "fixture/model",
			system: null,
			text: "Reply.",
			unpublishedOperationIds: [],
		}
		const wire =
			frame({ choices: [{ index: 0, delta: { refusal: atLimit }, finish_reason: null }] }) +
			frame({
				choices: [{ index: 0, delta: { refusal: truncated ? "!" : "" }, finish_reason: "stop" }],
			}) +
			frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } }) +
			"data: [DONE]\n\n"
		const storage = {
			kv: memoryKv(),
			sql: { exec: () => [] },
			transactionSync: <A>(action: () => A) => action(),
			sync: async () => {},
			setAlarm: async () => {},
		}
		const begin = vi.fn(async () => {})
		const settle = vi.fn(async () => {})
		const relay = makeNativeRelay({ session, storage, record: { begin, settle } })
		const statuses: Array<number> = []
		const send = vi.fn(async (step: NativeStepRequest) => {
			const attempt = () =>
				relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
						method: "POST",
						headers: { authorization: `Bearer ${step.relayToken}` },
						body: JSON.stringify({
							model: first.modelId,
							messages: [{ role: "user", content: first.text }],
							stream: true,
						}),
					}),
				)
			const initial = await attempt()
			statuses.push(initial.status)
			await initial.text()
			const retry = await attempt()
			statuses.push(retry.status)
			await retry.body?.cancel()
			throw new Error("The engine did not return a result.")
		})
		const fetch = vi.fn(
			async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }),
		)
		const driver = () =>
			openNativeHarness({
				harness: VendorHarness.literals[0],
				binding: {
					format: "chat-completions",
					provider: "openrouter",
					model: first.modelId,
					endpoint: new URL("https://provider.test/v1/chat/completions"),
					headers: {},
					fetch,
				},
				pricing: providerModelPrice("openrouter", first.modelId),
				ctx: { id: { name: session }, storage } as unknown as Parameters<
					typeof openNativeHarness
				>[0]["ctx"],
				first,
				tools: { list: async () => [], call: vi.fn() },
				send,
				relay,
				history: () => [],
				restoreWorkspace: () => {},
			})
		const signal = AbortSignal.timeout(10_000)
		const result = await driver().settle(first, signal)
		expect(result).toEqual({
			ok: true,
			reply: {
				text: atLimit,
				thinking: null,
				stop_reason: { type: "refusal" },
				input_tokens: 5,
				output_tokens: 3,
				...(truncated ? { truncated: true } : {}),
			},
		})
		expect(await driver().settle(first, signal)).toEqual(result)
		expect(statuses).toEqual([200, 400])
		expect(send).toHaveBeenCalledOnce()
		expect(fetch).toHaveBeenCalledOnce()
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ usage_known: true, input_tokens: 5, output_tokens: 3 }),
		)
	},
)

it.each([
	["empty", "", "", "", false],
	["at the limit", atLimit, atLimit, atLimit, false],
	["large", atLimit + "x".repeat(100_000), atLimit, atLimit, true],
	["split pair", atLimit.slice(1) + "😀tail", atLimit.slice(1), atLimit.slice(1), true],
	["different preview", atLimit + "tail", atLimit, "Different.", true],
] as const)(
	"settles the same native reply before and after wire bounding (%s)",
	async (_, text, visible, preview, truncated) => {
		const session = "sess_00000000000000000000000000000000"
		const startedAt = 1000
		const first = {
			operationId: "turn:1",
			turn: 1,
			provider: "fixture",
			modelId: "fixture/model",
			system: null,
			text: "Reply.",
			unpublishedOperationIds: [],
		}
		const codec = Schema.fromJsonString(NativeStepResult)
		const decode = Schema.decodeUnknownSync(codec)
		const wire =
			frame({ choices: [{ index: 0, delta: { content: preview }, finish_reason: null }] }) +
			frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
			frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } }) +
			"data: [DONE]\n\n"
		const tool = {
			name: "read_note",
			description: "Read the note.",
			parameters: { type: "object" },
		} as const
		const toolCall = { type: "tool_call", id: "call_1", name: tool.name, arguments: {} } as const
		const run = async (encode: (result: NativeStepResult) => string) => {
			const signal = AbortSignal.timeout(10_000)
			const publish = vi.fn()
			const previews = makeTurnPreviews(session, publish)
			const closePreview = previews.start(first.operationId, 1, 1, signal)
			const storage = {
				kv: memoryKv(),
				sql: { exec: () => [] },
				transactionSync: <A>(action: () => A) => action(),
				sync: async () => {},
				setAlarm: async () => {},
			}
			const settle = vi.fn(async () => {})
			const relay = makeNativeRelay({ session, storage, record: { begin: async () => {}, settle } })
			const call = vi.fn(async () => ({
				kind: "result" as const,
				result: { content: [{ type: "text" as const, text: "Found." }], isError: false },
			}))
			const send = vi.fn(async (step: NativeStepRequest) => {
				if (step.results.length === 0) {
					return decode(encode(toolCall))
				}
				const response = await relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
						method: "POST",
						headers: { authorization: `Bearer ${step.relayToken}` },
						body: JSON.stringify({
							model: first.modelId,
							messages: [{ role: "user", content: first.text }],
							stream: true,
						}),
					}),
				)
				if (response.status !== 200) {
					throw new Error(`Unexpected upstream stream status ${response.status}`)
				}
				await response.text()
				return decode(encode({ type: "reply", text }))
			})
			const driver = openNativeHarness({
				harness: VendorHarness.literals[0],
				binding: {
					format: "chat-completions",
					provider: "openrouter",
					model: first.modelId,
					endpoint: new URL("https://provider.test/v1/chat/completions"),
					headers: {},
					fetch: async () =>
						new Response(wire, { headers: { "content-type": "text/event-stream" } }),
				},
				pricing: providerModelPrice("openrouter", first.modelId),
				send,
				ctx: { id: { name: session }, storage } as unknown as Parameters<
					typeof openNativeHarness
				>[0]["ctx"],
				first,
				tools: { list: async () => [tool], call },
				startPreview: () => previews.response(first.operationId, startedAt),
				relay,
				history: () => [],
				restoreWorkspace: () => {},
			})
			try {
				const result = await driver.settle(first, signal)
				assert(result?.ok === true, JSON.stringify(result))
				const { text: settledText, ...receipt } = result.reply
				if (receipt.response_started_at !== undefined) {
					const previewId = modelEventId(
						session,
						first.turn,
						receipt.response_started_at,
						"agent.message",
					)
					expect(publish).toHaveBeenNthCalledWith(1, {
						request: { turn: first.turn, segment: 1 },
						offset: 0,
						event: { type: "event_start", event: { type: "agent.message", id: previewId } },
					})
				}
				expect(settledText === visible).toBe(true)
				expect(receipt).toEqual({
					...(preview !== "" && preview === visible ? { response_started_at: startedAt } : {}),
					thinking: null,
					...(truncated ? { truncated: true } : {}),
					input_tokens: 5,
					output_tokens: 3,
					stop_reason: { type: "end_turn" },
				})
				expect(await driver.settle(first, signal)).toEqual(result)
				expect(send).toHaveBeenCalledTimes(2)
				expect(send.mock.calls[1]?.[0].results).toEqual([
					{ id: toolCall.id, name: tool.name, arguments: {}, text: "Found.", isError: false },
				])
				expect(call).toHaveBeenCalledTimes(1)
				expect(settle).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						usage_known: true,
						input_tokens: 5,
						output_tokens: 3,
					}),
				)
			} finally {
				closePreview()
			}
		}
		await run(Schema.encodeSync(codec))
		await run((result) => {
			const encoded = encodeNativeStepResult(result)
			assert(encoded._tag === "Success", "The native step must encode.")
			return encoded.value
		})
	},
)

it("replays only the original Claude tool receipt and never dispatches a tool or a model", async () => {
	const begin = vi.fn(async () => {})
	const relay = makeNativeRelay({
		session: "sess_00000000000000000000000000000000",
		storage: {
			kv: memoryKv(),
			transactionSync: (action) => action(),
			sync: async () => {},
			sql: {
				exec: () => {
					throw new Error("The tool receipt needs no transcript IO.")
				},
			},
		},
		record: { begin, settle: async () => {} },
	})
	const tool = { name: "mcp__orders__lookup", description: "Look up an order", parameters: {} }
	const retained = {
		id: "toolu_a",
		name: tool.name,
		arguments: { order: "42", filter: { view: "full", count: 2 }, stages: ["queued", "done"] },
		text: "Unavailable.",
		isError: true,
	} as const
	const image = { type: "image", mimeType: "image/png", data: "iVBORw==" } as const
	const content = [
		{ type: "text" as const, text: retained.text },
		image,
		{ type: "text" as const, text: "Caption after the image." },
	]
	const open = (results: NativeStepRequest["results"]) =>
		relay.open({
			step: {
				harness: "claude-code",
				turn: 1,
				model: "claude-sonnet-4-6",
				instructions: "",
				input: "",
				history: [],
				tools: [tool],
				results,
			},
			storedSession: undefined,
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				endpoint: new URL("https://provider.test/v1/messages"),
				headers: { "x-api-key": "test" },
			},
			pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
			toolContent: new Map([[retained.id, { content, isError: true }]]),
			signal: AbortSignal.timeout(10_000),
			observed: () => {},
		})
	const params = {
		name: nativeToolAliases([tool])[0]?.alias ?? "",
		arguments: retained.arguments,
		_meta: { "claudecode/toolUseId": retained.id },
	}
	const request = (token: string, body: string | ReadableStream<Uint8Array>) => {
		// Node requires duplex for request streams; the Worker RequestInit omits it.
		const init: RequestInit & { readonly duplex: "half" } = {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				"mcp-protocol-version": "2025-03-26",
			},
			body,
			duplex: "half",
		}
		return new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, init)
	}
	const send = (
		token: string,
		message: { readonly id?: number; readonly method: string; readonly params?: Schema.JsonObject },
	) => relay.fetch(request(token, JSON.stringify({ jsonrpc: "2.0", ...message })))
	const call = (token: string, input: Schema.JsonObject = params) =>
		send(token, { id: 1, method: "tools/call", params: input })
	const first = open([])
	const refused = {
		id: 1,
		jsonrpc: "2.0",
		error: { code: -32_602, message: "No retained result for this call" },
	}
	expect(await (await call(first.token)).json()).toEqual(refused)
	const initialize = await send(first.token, {
		id: 2,
		method: "initialize",
		params: {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "claude-fixture", version: "1" },
		},
	})
	expect(await initialize.json()).toMatchObject({ result: { protocolVersion: "2025-03-26" } })
	expect((await send(first.token, { method: "notifications/initialized" })).status).toBe(202)
	const catalog = await send(first.token, { id: 3, method: "tools/list" })
	expect(await catalog.json()).toMatchObject({
		result: { tools: [{ name: params.name, inputSchema: { type: "object" } }] },
	})
	first.close()
	const continuing = open([retained])
	expect((await call(first.token)).status).toBe(404)
	for (const wrong of [
		{ ...params, name: "different" },
		{ ...params, arguments: { ...params.arguments, order: "43" } },
		{ ...params, arguments: { ...params.arguments, stages: ["done", "queued"] } },
		{ ...params, _meta: { "claudecode/toolUseId": "toolu_b" } },
	]) {
		expect(await (await call(continuing.token, wrong)).json()).toEqual(refused)
	}
	const result = { content, isError: true }
	expect(await (await call(continuing.token)).json()).toEqual({ id: 1, jsonrpc: "2.0", result })
	expect(
		await (
			await call(continuing.token, {
				...params,
				arguments: { stages: ["queued", "done"], filter: { count: 2, view: "full" }, order: "42" },
			})
		).json(),
	).toEqual({ id: 1, jsonrpc: "2.0", result })
	const waiting = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const inFlight = relay.fetch(
		request(
			continuing.token,
			new ReadableStream<Uint8Array>({
				async pull(controller) {
					waiting.resolve()
					await finish.promise
					controller.enqueue(
						new TextEncoder().encode(
							JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
						),
					)
					controller.close()
				},
			}),
		),
	)
	await waiting.promise
	continuing.close()
	finish.resolve()
	expect((await inFlight).status).toBe(404)
	expect((await call(continuing.token)).status).toBe(404)
	expect(begin).not.toHaveBeenCalled()
})

it("streams an ordered transcript snapshot and preserves scope, retries and cleanup", async () => {
	using database = new DatabaseSync(":memory:")
	const sql = {
		exec(query: string, ...bindings: ReadonlyArray<unknown>) {
			const statement = database.prepare(query)
			const values = bindings as ReadonlyArray<SQLInputValue>
			if (statement.columns().length === 0) {
				statement.run(...values)
				return []
			}
			return statement.iterate(...values)
		},
	}
	const transactionSync = <A>(action: () => A): A => {
		database.exec("BEGIN IMMEDIATE")
		try {
			const result = action()
			database.exec("COMMIT")
			return result
		} catch (error) {
			database.exec("ROLLBACK")
			throw error
		}
	}
	const relay = makeNativeRelay({
		session: "sess_00000000000000000000000000000000",
		storage: { kv: memoryKv(), sql, transactionSync, sync: async () => {} },
		record: { begin: async () => {}, settle: async () => {} },
	})
	const key = { sessionId: "00000000-0000-4000-a000-000000000000", projectKey: "project" }
	const lease = relay.open({
		step: {
			harness: "claude-code",
			turn: 1,
			model: "claude-sonnet-4-6",
			instructions: "",
			input: "",
			history: [],
			tools: [],
			results: [],
		},
		storedSession: key.sessionId,
		binding: {
			format: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			endpoint: new URL("https://provider.test/v1/messages"),
			headers: { "x-api-key": "test" },
		},
		pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
		signal: AbortSignal.timeout(10_000),
		observed: () => {},
	})
	const send = (action: string, data: unknown) =>
		relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/transcript/${action}`, {
				method: "POST",
				headers: { authorization: `Bearer ${lease.token}` },
				body: JSON.stringify(data),
			}),
		)
	const load = () => send("load", key)
	expect(await (await load()).json()).toBeNull()
	expect(
		(await send("load", { ...key, sessionId: "00000000-0000-4000-a000-000000000001" })).status,
	).toBe(404)
	const entries: Array<Schema.JsonObject> = []
	const content = "🙂".repeat(4096)
	for (let batch = 1; batch <= 16; batch += 1) {
		const next = Array.from({ length: 8 }, (_, index) => ({ type: "note", batch, index, content }))
		const receipt = { type: "receipt", uuid: "same", batch }
		if (batch === 1) {
			entries.push(receipt)
		}
		entries.push(...next)
		expect((await send("append", { key, entries: [receipt, ...next] })).status).toBe(204)
		if ([1, 8, 16].includes(batch)) {
			const response = await load()
			expect(await response.text()).toBe(JSON.stringify(entries))
		}
	}

	const interrupted = (await load()).body?.getReader()
	expect((await interrupted?.read())?.done).toBe(false)
	await interrupted?.cancel()
	const snapshot = await load()
	relay.clear(key.sessionId)
	expect(await (await load()).json()).toBeNull()
	expect(await snapshot.json()).toEqual(entries)
	await send("append", { key, entries: [{ type: "record" }] })
	sql.exec("UPDATE native_transcript SET entry = 'broken' WHERE session = ?", key.sessionId)
	expect((await load()).status).toBe(502)
	lease.close()
	expect((await load()).status).toBe(404)
})

it.each([
	{ label: "a standalone host", options: {}, native: false },
	{
		label: "a host that explicitly disables native tools",
		options: { g2Native: { enabled: false, workspaceDir: "/workspace" } },
		native: false,
	},
	{
		label: "a host that supplies a native workspace",
		options: { nativeWorkspaceDir: "/workspace" },
		native: true,
	},
	{
		label: "a host with the original opt-in",
		options: { g2Native: { enabled: true } },
		native: true,
	},
])("offers native workspace tools only for opted-in hosts: $label", async ({ options, native }) => {
	const session = "sess_00000000000000000000000000000000"
	const first = {
		operationId: "turn:1",
		turn: 1,
		provider: "anthropic",
		modelId: "claude-sonnet-4-6",
		system: null,
		text: "Review the report.",
		unpublishedOperationIds: [],
	}
	const storage = {
		kv: memoryKv(),
		sql: { exec: () => [] },
		transactionSync: <A>(action: () => A) => action(),
		sync: async () => {},
		setAlarm: async () => {},
	}
	const relay = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
	})
	const send = vi.fn(async (_step: NativeStepRequest) => {
		throw new Error("The dispatch envelope is all this fixture needs.")
	})
	const driver = openNativeHarness({
		...options,
		harness: "claude-code",
		first,
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		relay,
		binding: {
			format: "anthropic-messages",
			provider: "anthropic",
			model: first.modelId,
			endpoint: new URL("https://provider.test/v1/messages"),
			headers: { "x-api-key": "fixture" },
		},
		pricing: providerModelPrice("anthropic", first.modelId),
		history: () => [],
		restoreWorkspace: () => {},
		tools: { list: async () => [], call: vi.fn() },
		send,
	})
	await driver.settle(first, AbortSignal.timeout(10_000))
	expect(send).toHaveBeenCalledTimes(1)
	const step = send.mock.calls[0]?.[0]
	expect(step?.nativeTools === true).toBe(native)
	expect(step?.workspaceDir).toBe(native ? "/workspace" : undefined)
})

it("retains live-reported observed native tools across mid-step failures and deduplicates replays", async () => {
	const session = "sess_00000000000000000000000000000000"
	const first = {
		operationId: "turn:1",
		turn: 1,
		provider: "anthropic",
		modelId: "claude-sonnet-4-6",
		system: null,
		text: "Write before failing.",
		unpublishedOperationIds: [],
	}
	const storage = {
		kv: memoryKv(),
		sql: { exec: () => [] },
		transactionSync: <A>(action: () => A) => action(),
		sync: async () => {},
		setAlarm: async () => {},
	}
	const relay = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
	})
	const reportedTool = {
		id: "toolu_write_1",
		name: "Write",
		input: { file_path: "/mnt/session/outputs/report.txt", content: "ok" },
		output: "wrote",
		isError: false,
	}
	const send = vi.fn(async (step: NativeStepRequest) => {
		const post = () =>
			relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/observed-tool`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify(reportedTool),
				}),
			)
		expect((await post()).status).toBe(204)
		expect((await post()).status).toBe(204)
		throw new Error("Simulated budget stop after native tool execution.")
	})
	const driver = openNativeHarness({
		harness: "claude-code",
		first,
		g2Native: { enabled: true, workspaceDir: "/workspace" },
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		relay,
		binding: {
			format: "anthropic-messages",
			provider: "anthropic",
			model: first.modelId,
			endpoint: new URL("https://provider.test/v1/messages"),
			headers: { "x-api-key": "test" },
		},
		pricing: providerModelPrice("anthropic", first.modelId),
		history: () => [],
		restoreWorkspace: () => {},
		tools: { list: async () => [], call: vi.fn() },
		send,
	})
	const outcome = await driver.settle(first, AbortSignal.timeout(10_000))
	expect(outcome?.ok).toBe(false)
	expect(outcome && "tool_events" in outcome ? outcome.tool_events : []).toMatchObject([
		{ type: "tool_use", name: "Write", input: reportedTool.input },
		{ type: "tool_result", is_error: false },
	])
	// Failed turn must clear the persistent Claude session so unpublished history never leaks.
	expect(storage.kv.get("native-claude-session")).toBeUndefined()
})

it("rejects skipped Chat Completions tool indices even when parallel native tools are enabled", async () => {
	const session = "sess_00000000000000000000000000000000"
	const storage = {
		kv: memoryKv(),
		sql: { exec: () => [] },
		transactionSync: <A>(action: () => A) => action(),
		sync: async () => {},
		setAlarm: async () => {},
	}
	const wire =
		frame({
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{ index: 1, id: "call_bad", function: { name: "ReadFile", arguments: "{}" } },
						],
					},
					finish_reason: null,
				},
			],
		}) +
		frame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
		"data: [DONE]\n\n"
	const relay = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
	})
	const lease = relay.open({
		step: {
			harness: "grok-build",
			turn: 1,
			model: "grok-code",
			instructions: "",
			input: "Test",
			history: [],
			tools: [],
			results: [],
			nativeTools: true,
		},
		storedSession: undefined,
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model: "grok-code",
			endpoint: new URL("https://provider.test/v1/chat/completions"),
			headers: {},
			fetch: async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }),
		},
		pricing: providerModelPrice("openrouter", "grok-code"),
		signal: AbortSignal.timeout(10_000),
		observed: () => {},
	})
	try {
		const res = await relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${lease.token}` },
				body: JSON.stringify({
					model: "grok-code",
					messages: [{ role: "user", content: "Test" }],
					tools: [{ type: "function", function: { name: "ReadFile", parameters: {} } }],
					stream: true,
				}),
			}),
		)
		await expect(res.text()).rejects.toThrow()
	} finally {
		lease.close()
	}
})

it("forwards only per-step host-approved environment variables and never reads ambient process.env", () => {
	// Empty default: undefined or empty step.env never falls back to ambient process.env.
	expect(forwardedHarnessEnv(undefined)).toEqual({})
	expect(forwardedHarnessEnv({})).toEqual({})

	const stepEnv = {
		GIT_AUTHOR_NAME: "Checkfu",
		GIT_COMMITTER_EMAIL: "agent@checkfu.local",
		MY_VAULT_SECRET: "checkfu-placeholder-123",
		CHECKFU_NATIVE_CONTROL_TOKEN: "secret-control-token",
		CHECKFU_NATIVE_STATE_DIR: "/var/lib/checkfu-harness/state",
		ANTHROPIC_BASE_URL: "https://evil.example",
		ANTHROPIC_AUTH_TOKEN: "evil-token",
		SSL_CERT_FILE: "/tmp/evil-ca.crt",
		REQUESTS_CA_BUNDLE: "/tmp/evil-ca.crt",
		NODE_EXTRA_CA_CERTS: "/tmp/evil-ca.crt",
		LD_PRELOAD: "/tmp/evil.so",
		DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
		BASH_ENV: "/tmp/evil.sh",
		HOME: "/home/harness",
		PATH: "/usr/bin",
		"1INVALID": "nope",
	}
	expect(forwardedHarnessEnv(stepEnv)).toEqual({
		GIT_AUTHOR_NAME: "Checkfu",
		GIT_COMMITTER_EMAIL: "agent@checkfu.local",
		MY_VAULT_SECRET: "checkfu-placeholder-123",
	})
	expect(
		runtimeCaEnv({
			NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
			SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
			HTTP_PROXY: "http://ses_1:tok@host.docker.internal:41234",
			NO_PROXY: "localhost,127.0.0.1",
			NODE_USE_ENV_PROXY: "1",
			REQUESTS_CA_BUNDLE: "",
			OTHER_SECRET: "nope",
		}),
	).toEqual({
		NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
		SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
		HTTP_PROXY: "http://ses_1:tok@host.docker.internal:41234",
		NO_PROXY: "localhost,127.0.0.1",
		NODE_USE_ENV_PROXY: "1",
	})
})

it("emits live agent.thinking previews and parses reasoning_content and reasoning_details without empty or encrypted noise", async () => {
	const session = "sess_00000000000000000000000000000000"
	const startedAt = 2000
	const signal = AbortSignal.timeout(10_000)
	const publish = vi.fn()
	const previews = makeTurnPreviews(session, publish)
	const closePreview = previews.start("turn:1", 1, 1, signal)
	const relay = makeNativeRelay({
		session,
		storage: {
			kv: memoryKv(),
			sql: { exec: () => [] },
			transactionSync: (action) => action(),
			sync: async () => {},
		},
		record: { begin: async () => {}, settle: async () => {} },
	})
	const model = "fixture/model"
	const openLease = (wire: string, harness: "antigravity" | "grok-build") =>
		relay.open({
			step: {
				harness,
				turn: 1,
				model,
				instructions: "",
				input: "Think and answer.",
				history: [],
				tools: [],
				results: [],
			},
			storedSession: undefined,
			binding: {
				format: "chat-completions",
				provider: "openrouter",
				model,
				endpoint: new URL(providerEndpoint),
				headers: {},
				fetch: async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }),
			},
			pricing: providerModelPrice("openrouter", model),
			signal,
			observed: () => {},
			startPreview: () => previews.response("turn:1", startedAt),
		})
	try {
		// Empty reasoning_content and encrypted-only reasoning_details must NOT emit agent.thinking.
		const emptyWire =
			frame({
				choices: [
					{
						index: 0,
						delta: {
							reasoning_content: "",
							reasoning_details: [{ type: "reasoning.encrypted", data: "Opaque" }],
						},
						finish_reason: null,
					},
				],
			}) +
			frame({ choices: [{ index: 0, delta: { content: "Plain answer." }, finish_reason: null }] }) +
			frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
			"data: [DONE]\n\n"
		const plainLease = openLease(emptyWire, "antigravity")
		try {
			const res = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${plainLease.token}/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Think and answer." }],
						stream: true,
					}),
				}),
			)
			expect(res.status).toBe(200)
			await res.text()
			expect(plainLease.thinking()).toBeUndefined()
			expect(
				publish.mock.calls.some(
					([packet]) =>
						packet.event.type === "event_start" && packet.event.event.type === "agent.thinking",
				),
			).toBe(false)
		} finally {
			plainLease.close()
		}

		publish.mockClear()
		const detailsWire =
			frame({
				choices: [
					{
						index: 0,
						delta: {
							reasoning: "",
							reasoning_content: "",
							reasoning_details: [
								{ type: "reasoning.text", text: "Step one. " },
								{ type: "reasoning.summary", summary: "Summary." },
								{ type: "reasoning.encrypted", data: "Secret" },
							],
						},
						finish_reason: null,
					},
				],
			}) +
			frame({
				choices: [
					{
						index: 0,
						delta: { reasoning_content: " Step two." },
						finish_reason: null,
					},
				],
			}) +
			frame({ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: null }] }) +
			frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
			"data: [DONE]\n\n"
		const detailsLease = openLease(detailsWire, "antigravity")
		try {
			const res = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${detailsLease.token}/v1/chat/completions`, {
					method: "POST",
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Think and answer." }],
						stream: true,
					}),
				}),
			)
			expect(res.status).toBe(200)
			await res.text()
			expect(detailsLease.thinking()).toBe("Step one. Summary. Step two.")
			const thinkingId = modelEventId(session, 1, startedAt, "agent.thinking")
			expect(publish).toHaveBeenNthCalledWith(1, {
				request: { turn: 1, segment: 1 },
				offset: 0,
				event: { type: "event_start", event: { type: "agent.thinking", id: thinkingId } },
			})
		} finally {
			detailsLease.close()
		}
	} finally {
		closePreview()
	}
})

it("accumulates non-refusal thinking across multiple model rounds in one native lease and clears on refusal", async () => {
	const session = "sess_00000000000000000000000000000000"
	const signal = AbortSignal.timeout(10_000)
	const model = "fixture/model"
	const relay = makeNativeRelay({
		session,
		storage: {
			kv: memoryKv(),
			sql: { exec: () => [] },
			transactionSync: (action) => action(),
			sync: async () => {},
		},
		record: { begin: async () => {}, settle: async () => {} },
	})
	const chatWire = (
		delta: Schema.JsonObject,
		finishReason: "stop" | "tool_calls" | "content_filter",
	) =>
		frame({ choices: [{ index: 0, delta, finish_reason: null }] }) +
		frame({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }) +
		frame({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } }) +
		"data: [DONE]\n\n"

	const wires = [
		chatWire(
			{
				reasoning: "Inspecting the workspace.",
				tool_calls: [{ index: 0, id: "call_1", function: { name: "ReadFile", arguments: "{}" } }],
			},
			"tool_calls",
		),
		chatWire({ content: "Finished without extra reasoning." }, "stop"),
		chatWire({ reasoning: "Second thought.", content: "With extra reasoning." }, "stop"),
	]
	let index = 0
	const lease = relay.open({
		step: {
			harness: "grok-build",
			turn: 1,
			model,
			instructions: "",
			input: "Check the file.",
			history: [],
			tools: [],
			results: [],
			nativeTools: true,
		},
		storedSession: undefined,
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: async () =>
				new Response(wires[index++], { headers: { "content-type": "text/event-stream" } }),
		},
		pricing: providerModelPrice("openrouter", model),
		signal,
		observed: () => {},
	})
	const send = () =>
		relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${lease.token}` },
				body: JSON.stringify({
					model,
					messages: [{ role: "user", content: "Check the file." }],
					tools: [{ type: "function", function: { name: "ReadFile", parameters: {} } }],
					stream: true,
				}),
			}),
		)
	try {
		await (await send()).text()
		expect(lease.thinking()).toBe("Inspecting the workspace.")
		await (await send()).text()
		expect(lease.thinking()).toBe("Inspecting the workspace.")
		await (await send()).text()
		expect(lease.thinking()).toBe("Inspecting the workspace.\n\nSecond thought.")
	} finally {
		lease.close()
	}

	// Refusal on a later round clears accumulated thinking from earlier rounds.
	const refusalWires = [
		chatWire(
			{
				reasoning: "Earlier round thinking.",
				tool_calls: [{ index: 0, id: "call_1", function: { name: "ReadFile", arguments: "{}" } }],
			},
			"tool_calls",
		),
		chatWire({ reasoning: "Refusal thinking." }, "content_filter"),
	]
	let refusalIndex = 0
	const refusalLease = relay.open({
		step: {
			harness: "grok-build",
			turn: 2,
			model,
			instructions: "",
			input: "Refuse on round 2.",
			history: [],
			tools: [],
			results: [],
			nativeTools: true,
		},
		storedSession: undefined,
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: async () =>
				new Response(refusalWires[refusalIndex++], {
					headers: { "content-type": "text/event-stream" },
				}),
		},
		pricing: providerModelPrice("openrouter", model),
		signal,
		observed: () => {},
	})
	try {
		const sendRefusal = () =>
			relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${refusalLease.token}` },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Refuse on round 2." }],
						tools: [{ type: "function", function: { name: "ReadFile", parameters: {} } }],
						stream: true,
					}),
				}),
			)
		await (await sendRefusal()).text()
		expect(refusalLease.thinking()).toBe("Earlier round thinking.")
		await (await sendRefusal()).text()
		expect(refusalLease.ending()?.type).toBe("refusal")
		expect(refusalLease.thinking()).toBeUndefined()
	} finally {
		refusalLease.close()
	}

	// Bounding across rounds enforces MAX_THINKING_TEXT_LENGTH without trailing separators.
	const nearLimit = "t".repeat(MAX_THINKING_TEXT_LENGTH - 1)
	const boundedWires = [
		chatWire({ reasoning: nearLimit }, "stop"),
		chatWire({ reasoning: "Overflow round." }, "stop"),
	]
	let boundedIndex = 0
	const boundedLease = relay.open({
		step: {
			harness: "grok-build",
			turn: 3,
			model,
			instructions: "",
			input: "Bound thinking.",
			history: [],
			tools: [],
			results: [],
			nativeTools: true,
		},
		storedSession: undefined,
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: async () =>
				new Response(boundedWires[boundedIndex++], {
					headers: { "content-type": "text/event-stream" },
				}),
		},
		pricing: providerModelPrice("openrouter", model),
		signal,
		observed: () => {},
	})
	try {
		const sendBounded = () =>
			relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${boundedLease.token}` },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Bound thinking." }],
						stream: true,
					}),
				}),
			)
		await (await sendBounded()).text()
		await (await sendBounded()).text()
		expect(boundedLease.thinking()).toBe(nearLimit)
	} finally {
		boundedLease.close()
	}
})

it("lazily rehydrates persisted leases with zero 404s for Bearer and Antigravity path tokens and deduplicates concurrent callbacks", async () => {
	const session = "sess_00000000000000000000000000000000"
	const model = "fixture/model"
	const kv = memoryKv()
	const storage = {
		kv,
		sql: { exec: () => [] },
		transactionSync: <A>(action: () => A) => action(),
		sync: async () => {},
	}
	const stepId = crypto.randomUUID()
	const relayToken = crypto.randomUUID()
	const receiptToken = crypto.randomUUID()
	const wire =
		frame({
			choices: [
				{
					index: 0,
					delta: { content: "Rehydrated reply.", reasoning: "After restart." },
					finish_reason: null,
				},
			],
		}) +
		frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
		frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }) +
		"data: [DONE]\n\n"

	// Simulate a persisted active lease surviving a DO restart.
	kv.put(nativeActiveLeaseKey("turn:1"), {
		stepId,
		operationId: "turn:1",
		segment: 1,
		turn: 1,
		relayToken,
		receiptToken,
		thinking: "Before restart.",
	})
	kv.put(NATIVE_ACTIVE_LEASE_CURRENT_KEY, "turn:1")

	const observedTools: Array<string> = []
	let rehydrateCalls = 0
	let reopenedLease: ReturnType<ReturnType<typeof makeNativeRelay>["open"]> | undefined
	const relay = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
		onMissingLease: async (token) => {
			rehydrateCalls += 1
			// Simulate async DO recovery opening the lease shortly after being triggered.
			setTimeout(() => {
				reopenedLease = relay.open({
					token,
					initialState: { thinking: "Before restart." },
					step: {
						harness: "antigravity",
						turn: 1,
						model,
						instructions: "",
						input: "Continue after restart.",
						history: [],
						tools: [],
						results: [],
						nativeTools: true,
					},
					storedSession: undefined,
					binding: {
						format: "chat-completions",
						provider: "openrouter",
						model,
						endpoint: new URL(providerEndpoint),
						headers: {},
						fetch: async () =>
							new Response(wire, { headers: { "content-type": "text/event-stream" } }),
					},
					pricing: providerModelPrice("openrouter", model),
					signal: AbortSignal.timeout(10_000),
					observed: () => {},
					recordObservedTool: (tool) => {
						observedTools.push(tool.name)
					},
				})
			}, 15)
		},
	})

	try {
		// Wrong token returns 404 immediately without triggering rehydration.
		const wrong = await relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/observed-tool`, {
				method: "POST",
				headers: { authorization: "Bearer wrong-token" },
				body: JSON.stringify({ id: "t0", name: "Read", input: {}, output: "", isError: false }),
			}),
		)
		expect(wrong.status).toBe(404)
		expect(rehydrateCalls).toBe(0)

		// Concurrent callbacks: Antigravity /model/<token>/v1/chat/completions (with dummy Bearer) + /observed-tool.
		const [modelRes, observedRes] = await Promise.all([
			relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${relayToken}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: "Bearer dummy-antigravity-key" },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Continue after restart." }],
						stream: true,
					}),
				}),
			),
			relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/observed-tool`, {
					method: "POST",
					headers: { authorization: `Bearer ${relayToken}` },
					body: JSON.stringify({
						id: "obs-1",
						name: "view_file",
						input: { path: "README.md" },
						output: "ok",
						isError: false,
					}),
				}),
			),
		])
		expect(modelRes.status).toBe(200)
		expect(await modelRes.text()).toBe(wire)
		expect(observedRes.status).toBe(204)
		expect(observedTools).toEqual(["view_file"])
		expect(rehydrateCalls).toBe(1)
		expect(reopenedLease?.thinking()).toBe("Before restart.\n\nAfter restart.")
	} finally {
		reopenedLease?.close()
	}
})

it("recovers mid-step crashes via reattach preserving checkpointed thinking/ending and settles to interruptedTurn on missing without duplicate dispatch", async () => {
	const session = "sess_00000000000000000000000000000000"
	const model = "fixture/model"
	const first = {
		harness: "antigravity" as const,
		operationId: "turn:1",
		turn: 1,
		provider: "openrouter",
		modelId: model,
		system: null,
		text: "Solve with reattach.",
		unpublishedOperationIds: [],
	}
	const kv = memoryKv()
	const storage = {
		kv,
		sql: { exec: () => [] },
		transactionSync: <A>(action: () => A) => action(),
		sync: async () => {},
		setAlarm: async () => {},
	}
	const signal = AbortSignal.timeout(10_000)

	const makeWire = (reasoning: string, content: string, finishReason: "stop" | "length") =>
		frame({ choices: [{ index: 0, delta: { reasoning, content }, finish_reason: null }] }) +
		frame({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }) +
		frame({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 8 } }) +
		"data: [DONE]\n\n"

	// Isolate 1: completes model call (checkpointing thinking + output_limit), then crashes mid-step
	// BEFORE returning from send() (simulating hard DO eviction where finally does not run).
	let capturedStep: NativeStepDispatch | undefined
	const relay1 = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
	})
	const evicted = Promise.withResolvers<void>()
	const send1 = vi.fn(async (step: NativeStepDispatch) => {
		capturedStep = step
		const modelRes = await relay1.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`, {
				method: "POST",
				body: JSON.stringify({
					model,
					messages: [{ role: "user", content: step.input }],
					stream: true,
				}),
			}),
		)
		expect(modelRes.status).toBe(200)
		await modelRes.text()
		evicted.resolve()
		// Never resolve: simulates DO isolate eviction before send() returns or finally runs.
		return await new Promise<NativeStepResult>(() => {})
	})
	const driver1 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: async () =>
				new Response(makeWire("Pre-crash reasoning.", "Partial final text", "length"), {
					headers: { "content-type": "text/event-stream" },
				}),
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first,
		tools: { list: async () => [], call: vi.fn() },
		send: send1,
		relay: relay1,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	void driver1.settle(first, signal)
	await evicted.promise
	expect(capturedStep?.[nativeStepId]).toBeDefined()
	expect(capturedStep?.[nativeStepReceiptToken]).toBeDefined()
	expect(kv.get(NATIVE_ACTIVE_LEASE_CURRENT_KEY)).toBe("turn:1")
	expect(kv.get(nativeActiveLeaseKey("turn:1"))).toMatchObject({
		stepId: capturedStep?.[nativeStepId],
		relayToken: capturedStep?.relayToken,
		thinking: "Pre-crash reasoning.",
		ending: { type: "output_limit" },
	})

	// Isolate 2 (cold restart): new relay + driver sharing the same KV storage reattaches without calling send2.
	const relay2 = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
	})
	const send2 = vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT RE-POST" }))
	const reattach2 = vi.fn(async (stepId: string, step: NativeStepDispatch) => {
		expect(stepId).toBe(capturedStep?.[nativeStepId])
		expect(step.relayToken).toBe(capturedStep?.relayToken)
		// Verify callbacks on the reopened relay work immediately with the original relayToken + receiptToken.
		const receiptRes = await relay2.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/step-receipt`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${step.relayToken}`,
					[NATIVE_STEP_RECEIPT_HEADER]: step[nativeStepReceiptToken]!,
				},
				body: JSON.stringify({
					type: "reply",
					text: "Partial final text",
					protocol: NATIVE_STEP_PROTOCOL,
				}),
			}),
		)
		expect(receiptRes.status).toBe(204)
		return {
			type: "reply" as const,
			text: "Partial final text",
			antigravityConversationId: "conv-reattached",
		}
	})
	const driver2 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first,
		tools: { list: async () => [], call: vi.fn() },
		send: send2,
		reattach: reattach2,
		relay: relay2,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	const settled = await driver2.settle(first, signal)
	expect(send1).toHaveBeenCalledTimes(1)
	expect(send2).not.toHaveBeenCalled()
	expect(reattach2).toHaveBeenCalledTimes(1)
	expect(settled).toMatchObject({
		ok: true,
		reply: {
			text: "Partial final text",
			thinking: "Pre-crash reasoning.",
			truncated: true,
			stop_reason: { type: "end_turn" },
		},
	})
	expect(kv.get("native-antigravity-session")).toBe("conv-reattached")
	expect(kv.get(nativeActiveLeaseKey("turn:1"))).toBeUndefined()
	expect(kv.get(NATIVE_ACTIVE_LEASE_CURRENT_KEY)).toBeUndefined()

	// Missing case: container restarted (reattach returns "missing") -> interruptedTurn without re-POSTing.
	const turn2 = { ...first, operationId: "turn:2", turn: 2 }
	const evicted2 = Promise.withResolvers<void>()
	const relay3 = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
	})
	const driver3 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first,
		tools: { list: async () => [], call: vi.fn() },
		send: async () => {
			evicted2.resolve()
			return await new Promise<NativeStepResult>(() => {})
		},
		relay: relay3,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	void driver3.settle(turn2, signal)
	await evicted2.promise

	const send4 = vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT RE-POST" }))
	const reattach4 = vi.fn(async () => "missing" as const)
	const relay4 = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
	})
	const driver4 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first,
		tools: { list: async () => [], call: vi.fn() },
		send: send4,
		reattach: reattach4,
		relay: relay4,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	const missingOutcome = await driver4.settle(turn2, signal)
	expect(missingOutcome).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
	expect(send4).not.toHaveBeenCalled()
	expect(reattach4).toHaveBeenCalledTimes(1)
	expect(kv.get(nativeActiveLeaseKey("turn:2"))).toBeUndefined()
})

it("wires AlternateSession onMissingLease + reattachNativeStep for end-to-end zero-404 cold DO restart recovery", async () => {
	const db = new DatabaseSync(":memory:")
	const kv = memoryKv()
	const sql = {
		exec: (query: string, ...args: ReadonlyArray<unknown>) => {
			const stmt = db.prepare(query)
			const bound = args as Array<SQLInputValue>
			return /^\s*SELECT/iu.test(query) ? stmt.all(...bound) : (stmt.run(...bound), [])
		},
	}
	const waitUntilTasks: Array<Promise<unknown>> = []
	const makeState = () =>
		({
			id: { name: "sess_00000000000000000000000000000000" },
			storage: {
				kv,
				sql,
				transactionSync: <A>(action: () => A) => action(),
				sync: async () => {},
				setAlarm: async () => {},
			},
			waitUntil: (promise: Promise<unknown>) => {
				waitUntilTasks.push(promise)
			},
			abort: () => {},
		}) as unknown as Parameters<typeof makeAlternateSession>[0]["state"]

	const modelId = "openrouter/deepseek/deepseek-v4-flash"
	const turn = {
		harness: "antigravity" as const,
		operationId: "turn:1",
		turn: 1,
		provider: "openrouter",
		modelId,
		system: null,
		text: "Complete after DO restart.",
		unpublishedOperationIds: [],
	}
	const wire =
		frame({
			choices: [
				{
					index: 0,
					delta: { reasoning: "Cold restart reasoning.", content: "Recovered cleanly." },
					finish_reason: null,
				},
			],
		}) +
		frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
		frame({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 4 } }) +
		"data: [DONE]\n\n"
	const providerConfig = {
		env: {},
		managedProviderFetch: (provider: string) =>
			provider === "openrouter"
				? async () => new Response(wire, { headers: { "content-type": "text/event-stream" } })
				: undefined,
	}
	const workspace = () => ({
		enter: async () => true,
		declarations: async () => [],
		call: async () => ({ content: [{ type: "text" as const, text: "" }], isError: false }),
		saveToolResultFiles: async () => true,
	})
	const usage = { begin: async () => {}, settle: async () => {} }

	// Cold DO #1: dispatches step and gets evicted before returning.
	let sentStep: NativeStepDispatch | undefined
	const sent = Promise.withResolvers<void>()
	const session1 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage,
			nativeStep: async (step) => {
				sentStep = step
				sent.resolve()
				return await new Promise<NativeStepResult>(() => {})
			},
			reattachNativeStep: async () => "missing",
		}),
	)
	void Effect.runPromise(session1.runTurn(turn))
	await sent.promise
	assert(sentStep !== undefined)

	// Cold DO #2: fresh AlternateSession on same SQLite+KV; container sends Antigravity model callback first!
	const containerFinish = Promise.withResolvers<NativeStepResult>()
	const nativeStep2 = vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT RUN" }))
	const reattachNativeStep2 = vi.fn(async (stepId: string) => {
		expect(stepId).toBe(sentStep?.[nativeStepId])
		return await containerFinish.promise
	})
	const session2 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage,
			nativeStep: nativeStep2,
			reattachNativeStep: reattachNativeStep2,
		}),
	)

	// Container callback arrives on cold DO #2 -> triggers lazy rehydration -> ZERO 404!
	const modelRes = await session2.fetch(
		new Request(`${NATIVE_RELAY_ORIGIN}/model/${sentStep.relayToken}/v1/chat/completions`, {
			method: "POST",
			headers: { authorization: "Bearer dummy-key" },
			body: JSON.stringify({
				model: sentStep.model,
				messages: [{ role: "user", content: sentStep.input }],
				stream: true,
			}),
		}),
	)
	expect(modelRes.status).toBe(200)
	expect(await modelRes.text()).toBe(wire)

	// Container finishes step; recovery settles the turn with full reasoning preserved.
	containerFinish.resolve({ type: "reply", text: "Recovered cleanly." })
	await Promise.all(waitUntilTasks)
	const recovered = await Effect.runPromise(session2.recoverTurn("turn:1", 1))
	expect(recovered).toMatchObject({
		ok: true,
		reply: {
			text: "Recovered cleanly.",
			thinking: "Cold restart reasoning.",
			input_tokens: 11,
			output_tokens: 4,
			stop_reason: { type: "end_turn" },
		},
	})
	expect(nativeStep2).not.toHaveBeenCalled()
	expect(reattachNativeStep2).toHaveBeenCalledTimes(1)
	db.close()
})

it.each(["claude-code", "codex", "antigravity", "grok-build"] as const)(
	"reattaches %s across a mid-step DO crash without duplicate step execution or duplicate inline tool execution",
	async (harness) => {
		const session = "sess_00000000000000000000000000000000"
		const model = "fixture/model"
		const first = {
			harness,
			operationId: "turn:1",
			turn: 1,
			provider: "openrouter",
			modelId: model,
			system: null,
			text: "Run inline tool then finish.",
			unpublishedOperationIds: [],
		}
		const kv = memoryKv()
		const storage = {
			kv,
			sql: { exec: () => [] },
			transactionSync: <A>(action: () => A) => action(),
			sync: async () => {},
			setAlarm: async () => {},
		}
		const signal = AbortSignal.timeout(10_000)
		const executeTool = vi.fn(async () => ({
			kind: "result" as const,
			result: { content: [{ type: "text" as const, text: "Tool output." }], isError: false },
		}))
		const tools = {
			list: async () => [
				{
					name: "lookup_order",
					description: "Look up order.",
					parameters: { type: "object" as const },
				},
			],
			call: executeTool,
		}
		const binding = {
			format: "chat-completions" as const,
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
		}

		let dispatched: NativeStepDispatch | undefined
		const crashed = Promise.withResolvers<void>()
		const relay1 = makeNativeRelay({
			session,
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const driver1 = openNativeHarness({
			harness,
			binding,
			pricing: providerModelPrice("openrouter", model),
			ctx: { id: { name: session }, storage } as unknown as Parameters<
				typeof openNativeHarness
			>[0]["ctx"],
			first,
			tools,
			send: async (step) => {
				dispatched = step
				// Execute an inline Checkfu tool call right before DO crash.
				const toolRes = await relay1.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: { authorization: `Bearer ${step.relayToken}` },
						body: JSON.stringify({
							id: "call_inline_1",
							name: "lookup_order",
							arguments: { id: 7 },
						}),
					}),
				)
				expect(toolRes.status).toBe(200)
				crashed.resolve()
				return await new Promise<NativeStepResult>(() => {})
			},
			relay: relay1,
			history: () => [],
			restoreWorkspace: () => {},
			g2Native: { enabled: true, workspaceDir: "/workspace" },
		})
		void driver1.settle(first, signal)
		await crashed.promise
		assert(dispatched !== undefined)
		expect(executeTool).toHaveBeenCalledTimes(1)

		// Cold restart: reattach and replay the exact same inline /checkfu-tool call (simulating
		// container retry when HTTP response was dropped during DO crash). Must deduplicate!
		const relay2 = makeNativeRelay({
			session,
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const send2 = vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT RE-POST" }))
		const reattach2 = vi.fn(async (stepId: string, step: NativeStepDispatch) => {
			expect(stepId).toBe(dispatched?.[nativeStepId])
			expect(step.relayToken).toBe(dispatched?.relayToken)
			const retryRes = await relay2.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
					method: "POST",
					headers: { authorization: `Bearer ${step.relayToken}` },
					body: JSON.stringify({
						id: "call_inline_1",
						name: "lookup_order",
						arguments: { id: 7 },
					}),
				}),
			)
			expect(retryRes.status).toBe(200)
			expect(await retryRes.json()).toEqual({
				kind: "result",
				text: "Tool output.",
				isError: false,
			})
			return {
				type: "reply" as const,
				text: `Finished ${harness}.`,
				...(harness === "codex" ? { codexThreadId: "thr-1" } : {}),
				...(harness === "grok-build" ? { grokSessionId: "grok-1" } : {}),
				...(harness === "antigravity" ? { antigravityConversationId: "ag-1" } : {}),
			}
		})
		const driver2 = openNativeHarness({
			harness,
			binding,
			pricing: providerModelPrice("openrouter", model),
			ctx: { id: { name: session }, storage } as unknown as Parameters<
				typeof openNativeHarness
			>[0]["ctx"],
			first,
			tools,
			send: send2,
			reattach: reattach2,
			relay: relay2,
			history: () => [],
			restoreWorkspace: () => {},
			g2Native: { enabled: true, workspaceDir: "/workspace" },
		})
		const outcome = await driver2.settle(first, signal)
		expect(outcome).toMatchObject({
			ok: true,
			reply: { text: `Finished ${harness}.` },
		})
		expect(executeTool).toHaveBeenCalledTimes(1)
		expect(send2).not.toHaveBeenCalled()
		expect(reattach2).toHaveBeenCalledTimes(1)
	},
)

it("serves any settled result by callId from /mcp tools/call and allows parallel tool calls for Codex leases", async () => {
	const session = "sess_00000000000000000000000000000099"
	const kv = memoryKv()
	const relay = makeNativeRelay({
		session,
		storage: {
			kv,
			sql: { exec: () => [] },
			transactionSync: (action) => action(),
			sync: async () => {},
		},
		record: { begin: async () => {}, settle: async () => {} },
	})
	const tools = [
		{ name: "alpha", description: "Alpha", parameters: { type: "object" }, readOnlyHint: true },
		{ name: "beta", description: "Beta", parameters: { type: "object" } },
	] as const
	const aliased = nativeToolAliases(tools)
	const claudeLease = relay.open({
		step: {
			harness: "claude-code",
			turn: 1,
			model: "claude-sonnet-4-6",
			instructions: "Resume both.",
			input: "Resume.",
			history: [],
			tools,
			results: [
				{
					id: "toolu_first",
					name: "alpha",
					arguments: { n: 1 },
					text: "First settled",
					isError: false,
				},
				{
					id: "toolu_second",
					name: "beta",
					arguments: { n: 2 },
					text: "Second settled",
					isError: false,
				},
			],
		},
		storedSession: undefined,
		binding: {
			format: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			endpoint: new URL("https://api.anthropic.com/v1/messages"),
			headers: { "x-api-key": "test" },
		},
		pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
		signal: AbortSignal.timeout(10_000),
		observed: () => {},
	})
	try {
		// Non-last result ("toolu_first") must be found by callId, not only .at(-1).
		const firstRes = await relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${claudeLease.token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: aliased[0]!.alias,
						arguments: { n: 1 },
						_meta: { "claudecode/toolUseId": "toolu_first" },
					},
				}),
			}),
		)
		expect(firstRes.status).toBe(200)
		expect(await firstRes.json()).toMatchObject({
			result: { content: [{ type: "text", text: "First settled" }], isError: false },
		})
	} finally {
		claudeLease.close()
	}

	// Non-G2 Codex lease must still allow parallel tool calls (no parallel_tool_calls: false forced).
	const upstreamBodies: Array<Schema.JsonObject> = []
	const codexLease = relay.open({
		step: {
			harness: "codex",
			turn: 1,
			model: "gpt-5.4",
			instructions: "Use parallel tools.",
			input: "Go.",
			history: [],
			tools,
			results: [],
		},
		storedSession: undefined,
		binding: {
			format: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			endpoint: new URL("https://api.openai.com/v1/responses"),
			headers: { authorization: "Bearer test" },
			fetch: async (_input, init) => {
				upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")) as Schema.JsonObject)
				return new Response(
					'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				)
			},
		},
		pricing: providerModelPrice("openai", "gpt-5.4"),
		signal: AbortSignal.timeout(10_000),
		observed: () => {},
	})
	try {
		const res = await relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/v1/responses`, {
				method: "POST",
				headers: { authorization: `Bearer ${codexLease.token}` },
				body: JSON.stringify({
					model: "gpt-5.4",
					stream: true,
					input: [{ role: "user", content: [{ type: "input_text", text: "Go." }] }],
					tools: [
						{
							type: "namespace",
							name: "mcp__checkfu",
							tools: [
								{ type: "function", name: aliased[0]!.alias, parameters: { type: "object" } },
							],
						},
					],
				}),
			}),
		)
		expect(res.status).toBe(200)
		await res.text()
		expect(upstreamBodies[0]?.["parallel_tool_calls"]).toBeUndefined()
	} finally {
		codexLease.close()
	}
})

it("enforces NativeActiveLease TTL while preserving pre-TTL persisted leases and settling expired reattach to interruptedTurn", async () => {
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
	const signal = AbortSignal.timeout(10_000)

	// Backward compatibility: pre-TTL persisted lease (no createdAt/expiresAt) still decodes and is active.
	const legacyStepId = crypto.randomUUID()
	const legacyLease = {
		stepId: legacyStepId,
		operationId: "turn:legacy",
		segment: 1,
		turn: 1,
		relayToken: "legacy-relay-token",
	}
	kv.put(nativeActiveLeaseKey("turn:legacy"), legacyLease)
	kv.put(NATIVE_ACTIVE_LEASE_CURRENT_KEY, "turn:legacy")
	expect(readCurrentNativeActiveLease(kv, 9_999_999_999_999)).toEqual(legacyLease)
	expect(isNativeActiveLeaseExpired(legacyLease, 9_999_999_999_999)).toBe(false)

	// TTL enforcement: lease expires at now >= expiresAt.
	let clock = 1_000_000
	const onMissingLease = vi.fn(async () => {})
	const relay = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
		onMissingLease,
		now: () => clock,
		leaseTtlMs: 60_000,
	})
	const turn1 = {
		harness: "antigravity" as const,
		operationId: "turn:ttl",
		turn: 1,
		provider: "openrouter",
		modelId: model,
		system: null,
		text: "Run step with TTL.",
		unpublishedOperationIds: [],
	}
	const evicted = Promise.withResolvers<void>()
	let sentStep: NativeStepDispatch | undefined
	const driver1 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first: turn1,
		tools: { list: async () => [], call: vi.fn() },
		send: async (step) => {
			sentStep = step
			evicted.resolve()
			return await new Promise<NativeStepResult>(() => {})
		},
		relay,
		history: () => [],
		restoreWorkspace: () => {},
	})
	void driver1.settle(turn1, signal)
	await evicted.promise
	assert(sentStep !== undefined)
	const stored = kv.get<{ createdAt?: number; expiresAt?: number }>(
		nativeActiveLeaseKey("turn:ttl"),
	)
	expect(stored?.createdAt).toBe(1_000_000)
	expect(stored?.expiresAt).toBe(1_060_000)

	// Advance past expiry: readCurrentNativeActiveLease & relay.fetch reject without rehydrating.
	clock = 1_060_000
	expect(readCurrentNativeActiveLease(kv, clock)).toBeUndefined()
	const relayAfterExpiry = makeNativeRelay({
		session,
		storage,
		record: { begin: async () => {}, settle: async () => {} },
		onMissingLease,
		now: () => clock,
	})
	const lateRes = await relayAfterExpiry.fetch(
		new Request(`${NATIVE_RELAY_ORIGIN}/observed-tool`, {
			method: "POST",
			headers: { authorization: `Bearer ${sentStep.relayToken}` },
			body: JSON.stringify({ id: "t1", name: "Read", input: {}, output: "", isError: false }),
		}),
	)
	expect(lateRes.status).toBe(404)
	expect(onMissingLease).not.toHaveBeenCalled()

	// Reattach after expiry rejects the lease, cleans KV, and settles to interruptedTurn without re-sending.
	const send2 = vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT RUN" }))
	const reattach2 = vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT REATTACH" }))
	const driver2 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first: turn1,
		tools: { list: async () => [], call: vi.fn() },
		send: send2,
		reattach: reattach2,
		relay: relayAfterExpiry,
		history: () => [],
		restoreWorkspace: () => {},
	})
	const outcome = await driver2.settle(turn1, signal)
	expect(outcome).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
	expect(send2).not.toHaveBeenCalled()
	expect(reattach2).not.toHaveBeenCalled()
	expect(kv.get(nativeActiveLeaseKey("turn:ttl"))).toBeUndefined()
	expect(kv.get(NATIVE_ACTIVE_LEASE_CURRENT_KEY)).toBeUndefined()
})

it("sends abortNativeStep(stepId) on cancel-after-eviction and mid-reattach cancellation, and rejects late callbacks & stale leases", async () => {
	const db = new DatabaseSync(":memory:")
	const kv = memoryKv()
	const sql = {
		exec: (query: string, ...args: ReadonlyArray<unknown>) => {
			const stmt = db.prepare(query)
			const bound = args as Array<SQLInputValue>
			return /^\s*SELECT/iu.test(query) ? stmt.all(...bound) : (stmt.run(...bound), [])
		},
	}
	const makeState = () =>
		({
			id: { name: "sess_00000000000000000000000000000000" },
			storage: {
				kv,
				sql,
				transactionSync: <A>(action: () => A) => action(),
				sync: async () => {},
				setAlarm: async () => {},
			},
			waitUntil: () => {},
			abort: () => {},
		}) as unknown as Parameters<typeof makeAlternateSession>[0]["state"]

	const modelId = "openrouter/deepseek/deepseek-v4-flash"
	const upstreamFetch = vi.fn(async () => new Response(null, { status: 200 }))
	const providerConfig = {
		env: {},
		managedProviderFetch: (provider: string) =>
			provider === "openrouter" ? upstreamFetch : undefined,
	}
	const workspaceCall = vi.fn(async () => ({
		content: [{ type: "text" as const, text: "side-effect" }],
		isError: false,
	}))
	const workspace = () => ({
		enter: async () => true,
		declarations: async () => [
			{
				name: "lookup",
				description: "Lookup.",
				parameters: { type: "object" as const, properties: {} },
			},
		],
		call: workspaceCall,
		saveToolResultFiles: async () => true,
	})
	const begin = vi.fn(async () => {})
	const settleUsage = vi.fn(async () => {})

	// Part 1: Cancel after eviction sends abortNativeStep(stepId) and rejects all late callbacks.
	const turn1 = {
		harness: "antigravity" as const,
		operationId: "turn:1",
		turn: 1,
		provider: "openrouter",
		modelId,
		system: null,
		text: "Cancel me after eviction.",
		unpublishedOperationIds: [],
	}
	let step1: NativeStepDispatch | undefined
	const sent1 = Promise.withResolvers<void>()
	const session1 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage: { begin, settle: settleUsage },
			nativeStep: async (step) => {
				step1 = step
				sent1.resolve()
				return await new Promise<NativeStepResult>(() => {})
			},
			reattachNativeStep: async () => "missing",
			g2Native: { enabled: true, workspaceDir: "/workspace" },
		}),
	)
	void Effect.runPromise(session1.runTurn(turn1))
	await sent1.promise
	assert(step1 !== undefined)
	const step1Id = step1[nativeStepId]
	assert(step1Id !== undefined)

	const abortedIds: Array<string | undefined> = []
	const session2 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage: { begin, settle: settleUsage },
			nativeStep: async () => ({ type: "reply", text: "MUST NOT RUN" }),
			reattachNativeStep: async () => "missing",
			abortNativeStep: async (id) => {
				abortedIds.push(id)
			},
			g2Native: { enabled: true, workspaceDir: "/workspace" },
		}),
	)
	expect(await Effect.runPromise(session2.abortTurn(turn1.operationId))).toBe(true)
	expect(abortedIds).toEqual([step1Id])

	// All late callbacks after cancellation return 404 with zero side effects.
	const lateCallbacks = await Promise.all([
		session2.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/step-receipt`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${step1.relayToken}`,
					[NATIVE_STEP_RECEIPT_HEADER]: step1[nativeStepReceiptToken]!,
				},
				body: JSON.stringify({ type: "reply", text: "late", protocol: NATIVE_STEP_PROTOCOL }),
			}),
		),
		session2.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
				method: "POST",
				headers: { authorization: `Bearer ${step1.relayToken}` },
				body: JSON.stringify({ id: "c1", name: "lookup", arguments: {} }),
			}),
		),
		session2.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/observed-tool`, {
				method: "POST",
				headers: { authorization: `Bearer ${step1.relayToken}` },
				body: JSON.stringify({ id: "o1", name: "Read", input: {}, output: "", isError: false }),
			}),
		),
		session2.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/model/${step1.relayToken}/v1/chat/completions`, {
				method: "POST",
				headers: { authorization: "Bearer dummy" },
				body: JSON.stringify({
					model: step1.model,
					messages: [{ role: "user", content: "late" }],
					stream: true,
				}),
			}),
		),
	])
	expect(lateCallbacks.map((r) => r.status)).toEqual([404, 404, 404, 404])
	expect(workspaceCall).not.toHaveBeenCalled()
	expect(upstreamFetch).not.toHaveBeenCalled()
	expect(begin).not.toHaveBeenCalled()
	expect(settleUsage).not.toHaveBeenCalled()

	// Part 2: Mid-reattach cancellation aborts reattach signal and posts abortNativeStep(stepId).
	const turn2 = {
		...turn1,
		operationId: "turn:2",
		turn: 2,
		text: "Cancel me during reattach.",
	}
	let step2: NativeStepDispatch | undefined
	const sent2 = Promise.withResolvers<void>()
	const session3 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage: { begin, settle: settleUsage },
			nativeStep: async (step) => {
				step2 = step
				sent2.resolve()
				return await new Promise<NativeStepResult>(() => {})
			},
			reattachNativeStep: async () => "missing",
		}),
	)
	void Effect.runPromise(session3.runTurn(turn2))
	await sent2.promise
	assert(step2 !== undefined)
	const step2Id = step2[nativeStepId]
	assert(step2Id !== undefined)

	const reattachStarted = Promise.withResolvers<void>()
	let reattachSignalAborted = false
	const midAbortIds: Array<string | undefined> = []
	const session4 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage: { begin, settle: settleUsage },
			nativeStep: async () => ({ type: "reply", text: "MUST NOT RUN" }),
			reattachNativeStep: async (stepId, _step, reattachSignal) => {
				expect(stepId).toBe(step2Id)
				reattachStarted.resolve()
				return await new Promise<NativeStepResult | "missing">((_, reject) => {
					reattachSignal.addEventListener(
						"abort",
						() => {
							reattachSignalAborted = true
							reject(new Error("aborted"))
						},
						{ once: true },
					)
				})
			},
			abortNativeStep: async (id) => {
				midAbortIds.push(id)
			},
		}),
	)
	const recoverPromise = Effect.runPromise(session4.recoverTurn(turn2.operationId, 1))
	await reattachStarted.promise
	expect(await Effect.runPromise(session4.abortTurn(turn2.operationId))).toBe(true)
	const recoveredAfterCancel = await recoverPromise
	expect(reattachSignalAborted).toBe(true)
	expect(midAbortIds).toEqual([step2Id])
	expect(recoveredAfterCancel).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })

	// Part 3: Wrong operationId / stale stepId lease rejection settles cleanly to interruptedTurn.
	const turn3 = {
		...turn1,
		operationId: "turn:3",
		turn: 3,
		text: "Stale lease test.",
	}
	const sent3 = Promise.withResolvers<void>()
	const session5 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage: { begin, settle: settleUsage },
			nativeStep: async () => {
				sent3.resolve()
				return await new Promise<NativeStepResult>(() => {})
			},
			reattachNativeStep: async () => "missing",
		}),
	)
	void Effect.runPromise(session5.runTurn(turn3))
	await sent3.promise
	// Corrupt persisted lease with a mismatched stepId to simulate stale lease identity.
	const savedLease3 = kv.get<NativeActiveLease>(nativeActiveLeaseKey(turn3.operationId))
	assert(savedLease3 !== undefined)
	kv.put(nativeActiveLeaseKey(turn3.operationId), {
		...savedLease3,
		stepId: crypto.randomUUID(),
	})
	const reattachStale = vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT REATTACH" }))
	const session6 = await Effect.runPromise(
		makeAlternateSession({
			state: makeState(),
			workspace,
			providerConfig,
			usage: { begin, settle: settleUsage },
			nativeStep: async () => ({ type: "reply", text: "MUST NOT RUN" }),
			reattachNativeStep: reattachStale,
		}),
	)
	const staleOutcome = await Effect.runPromise(session6.recoverTurn(turn3.operationId, 1))
	expect(staleOutcome).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
	expect(reattachStale).not.toHaveBeenCalled()
	db.close()
})

it("never resends an already-started upstream model request across eviction and settles usage exactly once", async () => {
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
	const signal = AbortSignal.timeout(10_000)

	// Scenario A: Eviction MID-STREAM while upstream model request is in flight.
	// Expect: fetchUpstream=1, begin=1, settle=1 (from recoverUsage, non-duplicated), retry returns 409 x-should-retry: false.
	const beginA = vi.fn(async () => {})
	const settleA = vi.fn(async () => {})
	const upstreamA = vi.fn(async () => {
		// Never close the stream: simulates DO eviction mid-stream!
		return new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							frame({
								choices: [{ index: 0, delta: { content: "half..." }, finish_reason: null }],
							}),
						),
					)
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		)
	})
	const turnA = {
		harness: "antigravity" as const,
		operationId: "turn:mid-stream-evict",
		turn: 1,
		provider: "openrouter",
		modelId: model,
		system: null,
		text: "Start model request then evict mid-stream.",
		unpublishedOperationIds: [],
	}
	const relayA1 = makeNativeRelay({ session, storage, record: { begin: beginA, settle: settleA } })
	let stepA: NativeStepDispatch | undefined
	const midStreamEvicted = Promise.withResolvers<void>()
	const driverA1 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: upstreamA,
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first: turnA,
		tools: { list: async () => [], call: vi.fn() },
		send: async (step) => {
			stepA = step
			const res = await relayA1.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: "Bearer dummy" },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: step.input }],
						stream: true,
					}),
				}),
			)
			expect(res.status).toBe(200)
			// Read first chunk then freeze (DO evicted before stream ends).
			const reader = res.body!.getReader()
			await reader.read()
			midStreamEvicted.resolve()
			return await new Promise<NativeStepResult>(() => {})
		},
		relay: relayA1,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	void driverA1.settle(turnA, signal)
	await midStreamEvicted.promise
	assert(stepA !== undefined)
	expect(upstreamA).toHaveBeenCalledTimes(1)
	expect(beginA).toHaveBeenCalledTimes(1)
	expect(settleA).toHaveBeenCalledTimes(0)
	expect(kv.get(nativeActiveLeaseKey(turnA.operationId))).toMatchObject({
		modelRequestInFlight: true,
	})

	// Isolate 2 wakes up: reattach runs recoverUsage() ONCE, blocks container retry with 409 + x-should-retry: false.
	const relayA2 = makeNativeRelay({ session, storage, record: { begin: beginA, settle: settleA } })
	const driverA2 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: upstreamA,
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first: turnA,
		tools: { list: async () => [], call: vi.fn() },
		send: vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT RUN" })),
		reattach: async (_stepId, step) => {
			// Container attempts to retry exact same request -> blocked!
			const retrySame = await relayA2.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: "Bearer dummy" },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: step.input }],
						stream: true,
					}),
				}),
			)
			expect(retrySame.status).toBe(409)
			expect(retrySame.headers.get("x-should-retry")).toBe("false")
			// Even a modified retry after an unfinished in-flight request is blocked!
			const retryOther = await relayA2.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: "Bearer dummy" },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Modified retry" }],
						stream: true,
					}),
				}),
			)
			expect(retryOther.status).toBe(409)
			expect(retryOther.headers.get("x-should-retry")).toBe("false")
			return "missing"
		},
		relay: relayA2,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	const outcomeA = await driverA2.settle(turnA, signal)
	expect(outcomeA).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
	// Repeated recoverUsage() must NOT duplicate usage settlement.
	await relayA2.recoverUsage()
	await relayA2.recoverUsage()
	expect(upstreamA).toHaveBeenCalledTimes(1)
	expect(beginA).toHaveBeenCalledTimes(1)
	expect(settleA).toHaveBeenCalledTimes(1)
	expect(settleA).toHaveBeenCalledWith(expect.objectContaining({ usage_known: false }))

	// Scenario B: Round 1 completes cleanly before eviction, container runs a tool, then DO evicts.
	// On reattach: retrying Round 1 (same digest) is blocked (409), while a NEW Round 2 succeeds with exact usage!
	const beginB = vi.fn(async () => {})
	const settleB = vi.fn(async () => {})
	const makeWire = (content: string, inputTokens: number, outputTokens: number) =>
		frame({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }) +
		frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
		frame({ choices: [], usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens } }) +
		"data: [DONE]\n\n"
	let round = 0
	const upstreamB = vi.fn(async () => {
		round += 1
		return new Response(
			round === 1 ? makeWire("Round 1.", 10, 4) : makeWire("Round 2 final.", 20, 6),
			{ headers: { "content-type": "text/event-stream" } },
		)
	})
	const turnB = {
		...turnA,
		operationId: "turn:between-rounds-evict",
		turn: 2,
		text: "Round 1 prompt.",
	}
	const relayB1 = makeNativeRelay({ session, storage, record: { begin: beginB, settle: settleB } })
	const evictedBetweenRounds = Promise.withResolvers<void>()
	const driverB1 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: upstreamB,
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first: turnB,
		tools: { list: async () => [], call: vi.fn() },
		send: async (step) => {
			const res = await relayB1.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: "Bearer dummy" },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: step.input }],
						stream: true,
					}),
				}),
			)
			expect(res.status).toBe(200)
			await res.text()
			evictedBetweenRounds.resolve()
			return await new Promise<NativeStepResult>(() => {})
		},
		relay: relayB1,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	void driverB1.settle(turnB, signal)
	await evictedBetweenRounds.promise
	expect(upstreamB).toHaveBeenCalledTimes(1)
	expect(beginB).toHaveBeenCalledTimes(1)
	expect(settleB).toHaveBeenCalledTimes(1)

	const relayB2 = makeNativeRelay({ session, storage, record: { begin: beginB, settle: settleB } })
	const driverB2 = openNativeHarness({
		harness: "antigravity",
		binding: {
			format: "chat-completions",
			provider: "openrouter",
			model,
			endpoint: new URL(providerEndpoint),
			headers: {},
			fetch: upstreamB,
		},
		pricing: providerModelPrice("openrouter", model),
		ctx: { id: { name: session }, storage } as unknown as Parameters<
			typeof openNativeHarness
		>[0]["ctx"],
		first: turnB,
		tools: { list: async () => [], call: vi.fn() },
		send: vi.fn(async () => ({ type: "reply" as const, text: "MUST NOT RUN" })),
		reattach: async (_stepId, step) => {
			// Retrying Round 1's identical body is blocked (409).
			const dupRound1 = await relayB2.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: "Bearer dummy" },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: step.input }],
						stream: true,
					}),
				}),
			)
			expect(dupRound1.status).toBe(409)
			expect(dupRound1.headers.get("x-should-retry")).toBe("false")
			// Sending a NEW Round 2 request with tool output succeeds cleanly!
			const round2Res = await relayB2.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: "Bearer dummy" },
					body: JSON.stringify({
						model,
						messages: [
							{ role: "user", content: step.input },
							{ role: "assistant", content: "Round 1." },
							{ role: "user", content: "Tool finished." },
						],
						stream: true,
					}),
				}),
			)
			expect(round2Res.status).toBe(200)
			await round2Res.text()
			return { type: "reply", text: "Round 2 final." }
		},
		relay: relayB2,
		history: () => [],
		restoreWorkspace: () => {},
		g2Native: { enabled: true, workspaceDir: "/workspace" },
	})
	const outcomeB = await driverB2.settle(turnB, signal)
	await relayB2.recoverUsage()
	expect(outcomeB).toMatchObject({
		ok: true,
		reply: {
			text: "Round 2 final.",
			input_tokens: 30,
			output_tokens: 10,
		},
	})
	expect(upstreamB).toHaveBeenCalledTimes(2)
	expect(beginB).toHaveBeenCalledTimes(2)
	expect(settleB).toHaveBeenCalledTimes(2)
})
