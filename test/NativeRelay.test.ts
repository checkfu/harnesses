import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import {
	NATIVE_RELAY_ORIGIN,
	NativeStepResult,
	VendorHarness,
	encodeNativeStepResult,
	nativeToolAliases,
	managedStepPrompt,
} from "../src/Protocol/Native.ts"
import type { NativeStepRequest } from "../src/Protocol/Native.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/Limits.ts"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { assert, expect, it, vi } from "vitest"
import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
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
			const dispatch = (names: readonly string[]) =>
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
			const body = JSON.parse(String(binding.fetch.mock.calls[0]?.[1]?.body))
			expect(
				body.tools?.map(({ function: tool }: { function: { name: string } }) => tool.name),
			).toEqual(large ? ["read_resource", "call_mcp_tool"] : undefined)
			if (large) await expect(lazy.text()).resolves.toBe(wire)
			else await expect(lazy.text()).rejects.toThrow("unavailable tool")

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
		} catch (cause) {
			database.exec("ROLLBACK")
			throw cause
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
				new Response(wires[index++]!, { headers: { "content-type": "text/event-stream" } }),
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
				new Response(refusalWires[refusalIndex++]!, {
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
				new Response(boundedWires[boundedIndex++]!, {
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
