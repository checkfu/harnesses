import { describe, expect, it, vi } from "vitest"
import type * as Schema from "effect/Schema"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import {
	providerModelPrice,
	WEB_SEARCH_REQUEST_MICRO_USD,
} from "../src/Harness/ProviderModelUsage.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { NATIVE_RELAY_ORIGIN, nativeToolAliases } from "../src/Protocol/Native.ts"
import type { NativeStepRequest, NativeStepResult } from "../src/Protocol/Native.ts"
import {
	UNATTENDED_APPROVAL_REFUSAL,
	UNATTENDED_RESULT_REFUSAL,
	classifyToolKind,
} from "../src/Protocol/SessionFields.ts"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"

const memoryStorage = () => {
	const data = new Map<string, unknown>()
	return {
		data,
		storage: {
			kv: {
				get: <A>(key: string) => data.get(key) as A | undefined,
				put: (key: string, value: unknown) => {
					data.set(key, value)
				},
				delete: (key: string) => data.delete(key),
			},
			list: async <A>(options?: { readonly prefix?: string }) => {
				const out = new Map<string, A>()
				for (const [key, value] of data.entries()) {
					if (options?.prefix === undefined || key.startsWith(options.prefix)) {
						out.set(key, value as A)
					}
				}
				return out
			},
			sql: { exec: () => [] },
			transactionSync: <A>(action: () => A) => action(),
			sync: async () => {},
			setAlarm: async () => {},
		},
	}
}

const fakeCtx = (storage: ReturnType<typeof memoryStorage>["storage"], session: string) =>
	({
		id: { name: `session-runtime/1/${session}` },
		storage,
	}) as unknown as WorkerObjectState

const anthropicSse = (body: { readonly text: string; readonly webSearchRequests?: number }) => {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-6",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 100, output_tokens: 0 },
			},
		},
		...(body.webSearchRequests
			? [
					{
						type: "content_block_start",
						index: 0,
						content_block: {
							type: "server_tool_use",
							id: "srvtoolu_1",
							name: "web_search",
							input: { query: "checkfu" },
						},
					},
					{ type: "content_block_stop", index: 0 },
				]
			: []),
		{
			type: "content_block_start",
			index: body.webSearchRequests ? 1 : 0,
			content_block: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: body.webSearchRequests ? 1 : 0,
			delta: { type: "text_delta", text: body.text },
		},
		{ type: "content_block_stop", index: body.webSearchRequests ? 1 : 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: {
				output_tokens: 20,
				...(body.webSearchRequests
					? { server_tool_use: { web_search_requests: body.webSearchRequests } }
					: {}),
			},
		},
		{ type: "message_stop" },
	]
	return new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	)
}

describe("inline Checkfu tool execution and per-turn web search", () => {
	it("runs multiple auto-approved Checkfu tools inline in one container step across Claude /mcp and /checkfu-tool", async () => {
		const session = "sess_00000000000000000000000000000010"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			() => false,
			() => calls,
		)
		const execute = vi.fn(async (args: Schema.JsonObject) => ({
			content: [{ type: "text" as const, text: `echo:${String(args["text"] ?? "")}` }],
			isError: false,
		}))
		const first: HarnessTurnRequest = {
			harness: "claude-code",
			operationId: "turn:1",
			turn: 1,
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
			system: null,
			text: "Call echo twice.",
			unpublishedOperationIds: [],
		}
		const send = vi.fn(async (step: NativeStepRequest) => {
			const [aliasEntry] = nativeToolAliases(step.tools)
			expect(aliasEntry?.name).toBe("mcp__srv__echo")
			for (const [index, text] of ["one", "two"].entries()) {
				const callId = `toolu_inline_${index + 1}`
				const preflight = await relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({ id: callId, name: "mcp__srv__echo", arguments: { text } }),
					}),
				)
				expect(preflight.status).toBe(200)
				expect(await preflight.json()).toEqual({
					kind: "result",
					text: `echo:${text}`,
					isError: false,
				})
				// Verify Claude's /mcp endpoint serves the cached inline result without restarting the step.
				const mcpReply = await relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
							accept: "application/json, text/event-stream",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: index + 1,
							method: "tools/call",
							params: {
								name: aliasEntry!.alias,
								arguments: { text },
								_meta: { "claudecode/toolUseId": callId },
							},
						}),
					}),
				)
				expect(mcpReply.status).toBe(200)
				const parsed = (await mcpReply.json()) as {
					result?: { content?: Array<{ text?: string }>; isError?: boolean }
				}
				expect(parsed.result?.content?.[0]?.text).toBe(`echo:${text}`)
				expect(parsed.result?.isError).toBe(false)
			}
			return { type: "reply" as const, text: "Ran both inline." }
		})
		const driver = openNativeHarness({
			nativeWorkspaceDir: "/workspace",
			harness: "claude-code",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				endpoint: new URL("https://api.anthropic.com/v1/messages"),
				headers: { "x-api-key": "test" },
			},
			pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
			send,
			ctx: fakeCtx(storage, session),
			first,
			tools: {
				list: async () => [
					{
						name: "mcp__srv__echo",
						description: "Echo",
						parameters: { type: "object", properties: { text: { type: "string" } } },
					},
				],
				call: (turn, call, signal) =>
					actions.invoke(
						turn,
						call,
						{ name: "echo", server: "srv", awaits: null, execute },
						signal,
					),
			},
			relay,
			history: () => [],
			restoreWorkspace: actions.restoreWorkspace,
		})
		const outcome = await driver.settle(first, new AbortController().signal)
		expect(outcome).toMatchObject({ ok: true, reply: { text: "Ran both inline." } })
		expect(send).toHaveBeenCalledTimes(1)
		expect(execute).toHaveBeenCalledTimes(2)
		const events = actions.events(first)
		expect(events).toMatchObject([
			{ type: "tool_use", name: "echo", tool_kind: "checkfu", mcp_server_name: "srv" },
			{ type: "tool_result", content: [{ type: "text", text: "echo:one" }], is_error: false },
			{ type: "tool_use", name: "echo", tool_kind: "checkfu", mcp_server_name: "srv" },
			{ type: "tool_result", content: [{ type: "text", text: "echo:two" }], is_error: false },
		])
	})

	it("persists cursor as status=tool during inline execution so a crash mid-call recovers without re-executing", async () => {
		const session = "sess_00000000000000000000000000000011"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const first: HarnessTurnRequest = {
			harness: "codex",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: null,
			text: "Run slow tool.",
			unpublishedOperationIds: [],
		}
		const slowStarted = Promise.withResolvers<void>()
		const slowNever = Promise.withResolvers<never>()
		const execute = vi.fn(async () => {
			slowStarted.resolve()
			return slowNever.promise
		})
		const makeDriver = (send: (step: NativeStepRequest) => Promise<NativeStepResult>) => {
			const relay = makeNativeRelay({ session, storage, record })
			const calls = turnCalls()
			const actions = makeHarnessToolActions(
				storage,
				() => false,
				() => calls,
			)
			const driver = openNativeHarness({
				nativeWorkspaceDir: "/workspace",
				harness: "codex",
				binding: {
					format: "openai-responses",
					provider: "openai",
					model: "gpt-5.4",
					endpoint: new URL("https://api.openai.com/v1/responses"),
					headers: { authorization: "Bearer test" },
				},
				pricing: providerModelPrice("openai", "gpt-5.4"),
				send,
				ctx: fakeCtx(storage, session),
				first,
				tools: {
					list: async () => [
						{ name: "mcp__srv__slow", description: "Slow", parameters: { type: "object" } },
					],
					call: (turn, call, signal) =>
						actions.invoke(
							turn,
							call,
							{ name: "slow", server: "srv", awaits: null, execute },
							signal,
						),
				},
				relay,
				history: () => [],
				restoreWorkspace: actions.restoreWorkspace,
			})
			return { driver, relay, actions }
		}

		// Incarnation 1: starts slow inline call, then crashes (aborts).
		const crashController = new AbortController()
		const firstRun = makeDriver(async (step) => {
			void firstRun.relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ id: "call_slow_1", name: "mcp__srv__slow", arguments: {} }),
				}),
			)
			await slowStarted.promise
			// Simulate Worker crash while slow tool is running (before aborting the turn).
			return await new Promise<never>(() => {})
		})
		void firstRun.driver.settle(first, crashController.signal)
		await slowStarted.promise
		expect(execute).toHaveBeenCalledTimes(1)

		// Incarnation 2: recovers the exact in-flight tool call from SQLite without re-executing it.
		const receivedResults: Array<{ readonly text: string; readonly isError: boolean }> = []
		const secondRun = makeDriver(async (step) => {
			for (const r of step.results) {
				receivedResults.push({ text: r.text, isError: r.isError })
			}
			return { type: "reply" as const, text: "Recovered safely." }
		})
		const recovered = await secondRun.driver.settle(first, new AbortController().signal)
		expect(recovered).toMatchObject({ ok: true, reply: { text: "Recovered safely." } })
		expect(execute).toHaveBeenCalledTimes(1)
		expect(receivedResults).toHaveLength(1)
		expect(receivedResults[0]?.isError).toBe(true)
		expect(receivedResults[0]?.text).toContain("may have changed")
	})

	it("enforces per-turn allowWebSearch on relay and meters provider web search requests", async () => {
		const session = "sess_00000000000000000000000000000012"
		const capturedPayloads: Array<Schema.JsonObject> = []
		const settledCosts: Array<number | undefined> = []

		for (const allowWebSearch of [false, true]) {
			const { storage } = memoryStorage()
			const record = {
				begin: vi.fn(async () => {}),
				settle: vi.fn(async (input: { readonly cost?: { readonly micro_usd?: number | null } }) => {
					settledCosts.push(input.cost?.micro_usd ?? undefined)
				}),
			}
			const relay = makeNativeRelay({ session, storage, record })
			const calls = turnCalls()
			const actions = makeHarnessToolActions(
				storage,
				() => false,
				() => calls,
			)
			const turn: HarnessTurnRequest = {
				harness: "claude-code",
				operationId: `turn:${allowWebSearch ? 2 : 1}`,
				turn: allowWebSearch ? 2 : 1,
				provider: "anthropic",
				modelId: "claude-sonnet-4-6",
				system: null,
				text: "Search the web.",
				unpublishedOperationIds: [],
				allowWebSearch,
			}
			const send = vi.fn(async (step: NativeStepRequest) => {
				expect(step.allowWebSearch).toBe(allowWebSearch)
				const response = await relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							model: "claude-sonnet-4-6",
							max_tokens: 512,
							stream: true,
							messages: [{ role: "user", content: "Search the web." }],
							tools: [
								{ type: "web_search_20250305", name: "web_search" },
								{ name: "Read", input_schema: { type: "object" } },
							],
						}),
					}),
				)
				expect(response.status).toBe(200)
				await response.text()
				return { type: "reply" as const, text: "Done." }
			})
			const driver = openNativeHarness({
				nativeWorkspaceDir: "/workspace",
				harness: "claude-code",
				binding: {
					format: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					endpoint: new URL("https://api.anthropic.com/v1/messages"),
					headers: { "x-api-key": "test" },
					fetch: async (input, init) => {
						const raw =
							init?.body !== undefined
								? String(init.body)
								: typeof input === "object" && "text" in input
									? await input.text()
									: ""
						capturedPayloads.push(JSON.parse(raw) as Schema.JsonObject)
						return anthropicSse({
							text: "Done.",
							...(allowWebSearch ? { webSearchRequests: 2 } : {}),
						})
					},
				},
				pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
				send,
				ctx: fakeCtx(storage, session),
				first: turn,
				tools: {
					list: async () => [],
					call: async () => ({ kind: "result", result: { content: [], isError: false } }),
				},
				relay,
				history: () => [],
				restoreWorkspace: actions.restoreWorkspace,
			})
			const outcome = await driver.settle(turn, new AbortController().signal)
			expect(outcome).toMatchObject({ ok: true, reply: { text: "Done." } })
		}

		const limitedTools = (capturedPayloads[0]?.["tools"] ?? []) as Array<{ name?: string }>
		const unrestrictedTools = (capturedPayloads[1]?.["tools"] ?? []) as Array<{ name?: string }>
		expect(limitedTools.map((t) => t.name)).toEqual(["Read"])
		expect(unrestrictedTools.map((t) => t.name)).toEqual(["web_search", "Read"])
		expect((settledCosts[1] ?? 0) - (settledCosts[0] ?? 0)).toBe(2 * WEB_SEARCH_REQUEST_MICRO_USD)
	})

	it("classifies tool kinds consistently and exposes unified unattended refusal constants", () => {
		expect(classifyToolKind("Read")).toBe("read")
		expect(classifyToolKind("grep")).toBe("search")
		expect(classifyToolKind("apply_patch")).toBe("write")
		expect(classifyToolKind("Bash")).toBe("execute")
		expect(classifyToolKind("WebSearch")).toBe("web")
		expect(classifyToolKind("codemode")).toBe("checkfu")
		expect(classifyToolKind("lookup", "orders")).toBe("checkfu")
		expect(classifyToolKind("custom_unknown")).toBe("other")
		expect(UNATTENDED_APPROVAL_REFUSAL).toContain("Session is unattended")
		expect(UNATTENDED_RESULT_REFUSAL).toContain("Session is unattended")
	})

	it("preserves cursor=tool when the container step drops while an inline tool is still in flight", async () => {
		const session = "sess_00000000000000000000000000000013"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const first: HarnessTurnRequest = {
			harness: "codex",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: null,
			text: "Run slow tool.",
			unpublishedOperationIds: [],
		}
		const slowStarted = Promise.withResolvers<void>()
		const slowNever = Promise.withResolvers<never>()
		const execute = vi.fn(async () => {
			slowStarted.resolve()
			return slowNever.promise
		})
		const makeDriver = (send: (step: NativeStepRequest) => Promise<NativeStepResult>) => {
			const relay = makeNativeRelay({ session, storage, record })
			const calls = turnCalls()
			const actions = makeHarnessToolActions(
				storage,
				() => false,
				() => calls,
			)
			const driver = openNativeHarness({
				nativeWorkspaceDir: "/workspace",
				harness: "codex",
				binding: {
					format: "openai-responses",
					provider: "openai",
					model: "gpt-5.4",
					endpoint: new URL("https://api.openai.com/v1/responses"),
					headers: { authorization: "Bearer test" },
				},
				pricing: providerModelPrice("openai", "gpt-5.4"),
				send,
				ctx: fakeCtx(storage, session),
				first,
				tools: {
					list: async () => [
						{ name: "mcp__srv__slow", description: "Slow", parameters: { type: "object" } },
					],
					call: (turn, call, signal) =>
						actions.invoke(
							turn,
							call,
							{ name: "slow", server: "srv", awaits: null, execute },
							signal,
						),
				},
				relay,
				history: () => [],
				restoreWorkspace: actions.restoreWorkspace,
			})
			return { driver, relay }
		}

		// Incarnation 1: container transport throws Network connection lost while inline tool is still running.
		const firstRun = makeDriver(async (step) => {
			void firstRun.relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ id: "call_slow_drop", name: "mcp__srv__slow", arguments: {} }),
				}),
			)
			await slowStarted.promise
			throw new Error("Network connection lost.")
		})
		const pending = firstRun.driver.settle(first, new AbortController().signal)
		await slowStarted.promise
		// Wait a microtask turn so transport.exchange rejects while inline tool stays parked.
		await new Promise((resolve) => {
			setTimeout(resolve, 25)
		})
		// Incarnation 1 must NOT have overwritten the durable cursor with settled/native_harness_unavailable.
		// Concurrent inline execution keeps status="sending" (preserving nativeReceipt for step-reattach)
		// while recording the in-flight tool call for crash recovery.
		expect(storage.kv.get<Schema.JsonObject>("custom-attempt:turn:1")).toMatchObject({
			status: "sending",
			inFlightTools: [expect.objectContaining({ id: "call_slow_drop", name: "mcp__srv__slow" })],
		})
		void pending

		// Incarnation 2: recovers from cursor=tool without re-executing slow.
		const received: Array<{ readonly text: string; readonly isError: boolean }> = []
		const secondRun = makeDriver(async (step) => {
			for (const r of step.results) {
				received.push({ text: r.text, isError: r.isError })
			}
			return { type: "reply" as const, text: "Recovered from dropped step." }
		})
		const recovered = await secondRun.driver.settle(first, new AbortController().signal)
		expect(recovered).toMatchObject({ ok: true, reply: { text: "Recovered from dropped step." } })
		expect(execute).toHaveBeenCalledTimes(1)
		expect(received).toHaveLength(1)
		expect(received[0]?.isError).toBe(true)
		expect(received[0]?.text).toContain("may have changed")
	})

	const continuationModes = [
		"normal",
		"drop before dispatch",
		"drop after dispatch",
		"drop during later tool",
		"drop while scheduling later tool",
	] as const
	it.each(continuationModes)("keeps MCP images on Grok continuation (%s)", async (mode) => {
		const session = "sess_00000000000000000000000000000014"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			() => false,
			() => calls,
			() => true,
		)
		const pngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII="
		const first: HarnessTurnRequest = {
			harness: "grok-build",
			operationId: "turn:1",
			turn: 1,
			provider: "xai",
			modelId: "grok-code-fast-1",
			system: null,
			text: "Fetch the sample image.",
			unpublishedOperationIds: [],
		}
		const upstreamBodies: Array<Schema.JsonObject> = []
		const laterToolStarted = Promise.withResolvers<void>()
		const finishLaterTool = Promise.withResolvers<void>()
		const alarmStarted = Promise.withResolvers<void>()
		const setAlarm = storage.setAlarm
		let holdLaterAlarm = false
		storage.setAlarm = async () => {
			if (holdLaterAlarm) {
				holdLaterAlarm = false
				alarmStarted.resolve()
				await finishLaterTool.promise
			}
			await setAlarm()
		}
		const laterToolDrop =
			mode === "drop during later tool" || mode === "drop while scheduling later tool"
		let steps = 0
		const send = vi.fn(async (step: NativeStepRequest) => {
			const inlineTool = (id: string) =>
				relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({ id, name: "mcp__srv__report", arguments: {} }),
					}),
				)
			if (++steps === 1) {
				const inline = await inlineTool("call_img_1")
				expect(inline.status).toBe(200)
				if (mode === "drop before dispatch") {
					throw new Error("The container response was lost.")
				}
			}
			const modelResponse = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: "grok-code-fast-1",
						stream: true,
						messages: [
							{ role: "user", content: "Fetch the sample image." },
							{
								role: "tool",
								tool_call_id: step.results.at(-1)?.id ?? "call_img_1",
								content: "Sample report caption",
							},
						],
					}),
				}),
			)
			expect(modelResponse.status).toBe(200)
			await modelResponse.text()
			if (steps === 1 && laterToolDrop) {
				holdLaterAlarm = mode === "drop while scheduling later tool"
				void inlineTool("call_img_2")
				await (holdLaterAlarm ? alarmStarted.promise : laterToolStarted.promise)
				setTimeout(() => finishLaterTool.resolve(), 0)
				throw new Error("The container response was lost.")
			}
			if (steps === 1 && mode === "drop after dispatch") {
				throw new Error("The container response was lost.")
			}
			return { type: "reply" as const, text: "Saw the image." }
		})
		const driver = openNativeHarness({
			nativeWorkspaceDir: "/workspace",
			harness: "grok-build",
			binding: {
				format: "chat-completions",
				provider: "xai",
				model: "grok-code-fast-1",
				endpoint: new URL("https://api.x.ai/v1/chat/completions"),
				headers: { authorization: "Bearer test" },
				fetch: async (_input, init) => {
					upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")) as Schema.JsonObject)
					return new Response(
						'data: {"id":"cmpl_1","object":"chat.completion.chunk","created":1,"model":"grok-code-fast-1","choices":[{"index":0,"delta":{"role":"assistant","content":"Saw the image."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
						{ headers: { "content-type": "text/event-stream" } },
					)
				},
			},
			pricing: providerModelPrice("xai", "grok-code-fast-1"),
			send,
			ctx: fakeCtx(storage, session),
			first,
			tools: {
				list: async () => [
					{ name: "mcp__srv__report", description: "Report", parameters: { type: "object" } },
				],
				call: (turn, call, signal) =>
					actions.invoke(
						turn,
						call,
						{
							name: "report",
							server: "srv",
							awaits: null,
							execute: async () => {
								if (call.id === "call_img_2" && mode === "drop during later tool") {
									laterToolStarted.resolve()
									await finishLaterTool.promise
								}
								return {
									content: [
										{ type: "image" as const, data: pngBase64, mimeType: "image/png" },
										{ type: "text" as const, text: "Sample report caption" },
									],
									isError: false,
								}
							},
						},
						signal,
					),
			},
			relay,
			history: () => [],
			restoreWorkspace: actions.restoreWorkspace,
			stepToolImages: actions.stepToolImages,
		})
		const outcome = await driver.settle(first, new AbortController().signal)
		expect(send).toHaveBeenCalledTimes(mode === "drop before dispatch" || laterToolDrop ? 2 : 1)
		if (mode === "drop after dispatch") {
			expect(outcome).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
		} else {
			expect(outcome).toMatchObject({ ok: true, reply: { text: "Saw the image." } })
		}
		expect(upstreamBodies).toHaveLength(laterToolDrop ? 2 : 1)
		const messages = upstreamBodies.at(-1)?.["messages"] as Array<{
			role: string
			content: unknown
		}>
		const attachment = messages.at(-1)
		expect(attachment?.role).toBe("user")
		expect(JSON.stringify(attachment?.content)).toContain(`data:image/png;base64,${pngBase64}`)
		expect(JSON.stringify(attachment?.content)).toContain("Sample report caption")
	})

	it("injects recovered tool_use/tool_result pairs for claude-code when step 2 starts fresh after a crash", async () => {
		const session = "sess_00000000000000000000000000000015"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const captured: Array<Schema.JsonObject> = []
		const lease = relay.open({
			step: {
				harness: "claude-code",
				turn: 1,
				model: "claude-sonnet-4-6",
				instructions: "Complete the task.",
				input: "Run slow.",
				history: [],
				tools: [{ name: "mcp__srv__slow", description: "Slow", parameters: { type: "object" } }],
				results: [
					{
						id: "toolu_slow_1",
						name: "mcp__srv__slow",
						arguments: { text: "restart" },
						text: "The tool may have changed provider state.",
						isError: true,
					},
				],
				nativeTools: true,
			},
			storedSession: "sess-uuid",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				endpoint: new URL("https://api.anthropic.com/v1/messages"),
				headers: { "x-api-key": "test" },
				fetch: async (_input, init) => {
					captured.push(JSON.parse(String(init?.body ?? "{}")) as Schema.JsonObject)
					return anthropicSse({ text: "Done." })
				},
			},
			pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
			signal: new AbortController().signal,
			observed: () => {},
		})
		try {
			const res = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${lease.token}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: "claude-sonnet-4-6",
						max_tokens: 512,
						stream: true,
						messages: [{ role: "user", content: "Run slow." }],
						tools: [],
					}),
				}),
			)
			expect(res.status).toBe(200)
			await res.text()
		} finally {
			lease.close()
		}
		expect(captured).toHaveLength(1)
		expect(captured[0]?.["messages"]).toEqual([
			{ role: "user", content: "Run slow." },
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_slow_1",
						name: "mcp__checkfu__cf0_mcp__srv__slow",
						input: { text: "restart" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_slow_1",
						content: "The tool may have changed provider state.",
						is_error: true,
					},
				],
			},
		])
	})

	it("restores images on inline failed claude-code MCP tool results via updated latestToolResultId", async () => {
		const session = "sess_00000000000000000000000000000016"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			() => false,
			() => calls,
			() => true,
		)
		const pngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII="
		const first: HarnessTurnRequest = {
			harness: "claude-code",
			operationId: "turn:1",
			turn: 1,
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
			system: null,
			text: "Call failing image tool.",
			unpublishedOperationIds: [],
		}
		const captured: Array<Schema.JsonObject> = []
		const send = vi.fn(async (step: NativeStepRequest) => {
			const [aliasEntry] = nativeToolAliases(step.tools)
			const inline = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ id: "toolu_fail_img", name: "mcp__srv__report", arguments: {} }),
				}),
			)
			expect(inline.status).toBe(200)
			const res = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: "claude-sonnet-4-6",
						max_tokens: 512,
						stream: true,
						messages: [
							{ role: "user", content: "Call failing image tool." },
							{
								role: "assistant",
								content: [
									{
										type: "tool_use",
										id: "toolu_fail_img",
										name: `mcp__checkfu__${aliasEntry!.alias}`,
										input: {},
									},
								],
							},
							{
								role: "user",
								content: [
									{
										type: "tool_result",
										tool_use_id: "toolu_fail_img",
										content: "Failed caption",
										is_error: true,
									},
								],
							},
						],
						tools: [],
					}),
				}),
			)
			expect(res.status).toBe(200)
			await res.text()
			return { type: "reply" as const, text: "Handled failed image." }
		})
		const driver = openNativeHarness({
			nativeWorkspaceDir: "/workspace",
			harness: "claude-code",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				endpoint: new URL("https://api.anthropic.com/v1/messages"),
				headers: { "x-api-key": "test" },
				fetch: async (_input, init) => {
					captured.push(JSON.parse(String(init?.body ?? "{}")) as Schema.JsonObject)
					return anthropicSse({ text: "Handled failed image." })
				},
			},
			pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
			send,
			ctx: fakeCtx(storage, session),
			first,
			tools: {
				list: async () => [
					{ name: "mcp__srv__report", description: "Report", parameters: { type: "object" } },
				],
				call: (turn, call, signal) =>
					actions.invoke(
						turn,
						call,
						{
							name: "report",
							server: "srv",
							awaits: null,
							execute: async () => ({
								content: [
									{ type: "image" as const, data: pngBase64, mimeType: "image/png" },
									{ type: "text" as const, text: "Failed caption" },
								],
								isError: true,
							}),
						},
						signal,
					),
			},
			relay,
			history: () => [],
			restoreWorkspace: actions.restoreWorkspace,
			stepToolImages: actions.stepToolImages,
		})
		const outcome = await driver.settle(first, new AbortController().signal)
		expect(outcome).toMatchObject({ ok: true, reply: { text: "Handled failed image." } })
		expect(captured).toHaveLength(1)
		expect(JSON.stringify(captured[0]?.["messages"])).toContain(pngBase64)
		expect(JSON.stringify(captured[0]?.["messages"])).toContain("Failed caption")
	})

	it("executes concurrent inline /checkfu-tool requests in parallel without serializing them", async () => {
		const session = "sess_00000000000000000000000000000021"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			() => false,
			() => calls,
			() => true,
		)
		const first: HarnessTurnRequest = {
			harness: "codex",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: null,
			text: "Run two tools at once.",
			unpublishedOperationIds: [],
		}
		// Barrier: call A only completes once call B has ALSO started executing!
		const startedA = Promise.withResolvers<void>()
		const startedB = Promise.withResolvers<void>()
		let maxConcurrent = 0
		let active = 0
		const send = vi.fn(async (step: NativeStepRequest) => {
			const [resA, resB] = await Promise.all([
				relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							id: "call_par_a",
							name: "mcp__srv__probe",
							arguments: { id: "a" },
						}),
					}),
				),
				relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							id: "call_par_b",
							name: "mcp__srv__probe",
							arguments: { id: "b" },
						}),
					}),
				),
			])
			expect(resA.status).toBe(200)
			expect(resB.status).toBe(200)
			expect(await resA.json()).toEqual({ kind: "result", text: "done:a", isError: false })
			expect(await resB.json()).toEqual({ kind: "result", text: "done:b", isError: false })
			return { type: "reply" as const, text: "Both ran concurrently." }
		})
		const driver = openNativeHarness({
			nativeWorkspaceDir: "/workspace",
			harness: "codex",
			binding: {
				format: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				endpoint: new URL("https://api.openai.com/v1/responses"),
				headers: { authorization: "Bearer test" },
			},
			pricing: providerModelPrice("openai", "gpt-5.4"),
			send,
			ctx: fakeCtx(storage, session),
			first,
			tools: {
				list: async () => [
					{
						name: "mcp__srv__probe",
						description: "Probe parallel execution",
						parameters: { type: "object", properties: { id: { type: "string" } } },
						readOnlyHint: true,
					},
				],
				call: (turn, call, signal) =>
					actions.invoke(
						turn,
						call,
						{
							name: "probe",
							server: "srv",
							awaits: null,
							execute: async (input) => {
								active += 1
								maxConcurrent = Math.max(maxConcurrent, active)
								try {
									if (input["id"] === "a") {
										startedA.resolve()
										await startedB.promise
									} else {
										startedB.resolve()
										await startedA.promise
									}
									return {
										content: [{ type: "text" as const, text: `done:${String(input["id"])}` }],
										isError: false,
									}
								} finally {
									active -= 1
								}
							},
						},
						signal,
					),
			},
			relay,
			history: () => [],
			restoreWorkspace: actions.restoreWorkspace,
		})
		const outcome = await driver.settle(first, new AbortController().signal)
		expect(outcome).toMatchObject({ ok: true, reply: { text: "Both ran concurrently." } })
		expect(maxConcurrent).toBe(2)
	})

	it("pauses batched tool_calls together, settles partial answers incrementally, and resumes with all results", async () => {
		const session = "sess_00000000000000000000000000000022"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			() => false,
			() => calls,
			() => true,
		)
		const first: HarnessTurnRequest = {
			harness: "codex",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: null,
			text: "Confirm two actions.",
			unpublishedOperationIds: [],
		}
		const executed: Array<string> = []
		const receivedResults: Array<NativeStepRequest["results"]> = []
		const send = vi.fn(async (step: NativeStepRequest) => {
			receivedResults.push(step.results)
			if (step.results.length === 0) {
				return {
					type: "tool_calls" as const,
					calls: [
						{ id: "call_confirm_1", name: "mcp__srv__confirm", arguments: { which: "first" } },
						{ id: "call_confirm_2", name: "mcp__srv__confirm", arguments: { which: "second" } },
					],
				}
			}
			return { type: "reply" as const, text: "Both confirmations settled." }
		})
		const driver = openNativeHarness({
			nativeWorkspaceDir: "/workspace",
			harness: "codex",
			binding: {
				format: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				endpoint: new URL("https://api.openai.com/v1/responses"),
				headers: { authorization: "Bearer test" },
			},
			pricing: providerModelPrice("openai", "gpt-5.4"),
			send,
			ctx: fakeCtx(storage, session),
			first,
			tools: {
				list: async () => [
					{
						name: "mcp__srv__confirm",
						description: "Needs confirmation",
						parameters: { type: "object", properties: { which: { type: "string" } } },
					},
				],
				call: (turn, call, signal) =>
					actions.invoke(
						turn,
						call,
						{
							name: "confirm",
							server: "srv",
							awaits: "confirmation",
							execute: async (input) => {
								const which = String(input["which"])
								executed.push(which)
								return {
									content: [{ type: "text" as const, text: `confirmed:${which}` }],
									isError: false,
								}
							},
						},
						signal,
					),
			},
			relay,
			history: () => [],
			restoreWorkspace: actions.restoreWorkspace,
		})

		// Round 1: both calls pause together.
		const pausedBoth = await driver.settle(first, new AbortController().signal)
		expect(pausedBoth?.ok).toBe("paused")
		if (pausedBoth === null || pausedBoth.ok !== "paused") {
			throw new Error("Expected paused outcome")
		}
		expect(pausedBoth.calls).toHaveLength(2)
		const [parked1, parked2] = pausedBoth.calls
		expect(parked1).toBeDefined()
		expect(parked2).toBeDefined()
		expect(executed).toEqual([])

		// Answer only the first confirmation -> first executes & persists, second stays paused!
		expect(
			actions.answerCall(parked1!.tool_use_id, {
				type: "confirmation",
				allow: true,
				deny_message: "",
			}),
		).toBe("delivered")
		const pausedOne = await driver.settle(first, new AbortController().signal)
		expect(pausedOne?.ok).toBe("paused")
		if (pausedOne === null || pausedOne.ok !== "paused") {
			throw new Error("Expected single remaining paused call")
		}
		expect(pausedOne.calls).toHaveLength(1)
		expect(pausedOne.calls[0]?.tool_use_id).toBe(parked2!.tool_use_id)
		expect(executed).toEqual(["first"])
		expect(send).toHaveBeenCalledTimes(1)

		// Answer the second confirmation -> second executes (first is NOT re-run), container resumes with BOTH results!
		expect(
			actions.answerCall(parked2!.tool_use_id, {
				type: "confirmation",
				allow: true,
				deny_message: "",
			}),
		).toBe("delivered")
		const completed = await driver.settle(first, new AbortController().signal)
		expect(completed).toMatchObject({ ok: true, reply: { text: "Both confirmations settled." } })
		expect(executed).toEqual(["first", "second"])
		expect(send).toHaveBeenCalledTimes(2)
		expect(receivedResults[1]).toEqual([
			{
				id: "call_confirm_1",
				name: "mcp__srv__confirm",
				arguments: { which: "first" },
				text: "confirmed:first",
				isError: false,
			},
			{
				id: "call_confirm_2",
				name: "mcp__srv__confirm",
				arguments: { which: "second" },
				text: "confirmed:second",
				isError: false,
			},
		])
	})

	it("recovers two concurrent inFlightTools safely without re-executing either on container drop", async () => {
		const session = "sess_00000000000000000000000000000023"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const first: HarnessTurnRequest = {
			harness: "codex",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: null,
			text: "Run two slow tools.",
			unpublishedOperationIds: [],
		}
		const startedA = Promise.withResolvers<void>()
		const startedB = Promise.withResolvers<void>()
		const execute = vi.fn(async (input: Schema.JsonObject) => {
			if (input["which"] === "a") {
				startedA.resolve()
			} else {
				startedB.resolve()
			}
			return await new Promise<{
				content: Array<{ type: "text"; text: string }>
				isError: boolean
			}>(() => {})
		})
		const makeDriver = (send: (step: NativeStepRequest) => Promise<NativeStepResult>) => {
			const relay = makeNativeRelay({ session, storage, record })
			const actions = makeHarnessToolActions(
				storage,
				() => false,
				() => turnCalls(),
				() => true,
			)
			const driver = openNativeHarness({
				nativeWorkspaceDir: "/workspace",
				harness: "codex",
				binding: {
					format: "openai-responses",
					provider: "openai",
					model: "gpt-5.4",
					endpoint: new URL("https://api.openai.com/v1/responses"),
					headers: { authorization: "Bearer test" },
				},
				pricing: providerModelPrice("openai", "gpt-5.4"),
				send,
				ctx: fakeCtx(storage, session),
				first,
				tools: {
					list: async () => [
						{ name: "mcp__srv__slow", description: "Slow", parameters: { type: "object" } },
					],
					call: (turn, call, signal) =>
						actions.invoke(
							turn,
							call,
							{ name: "slow", server: "srv", awaits: null, execute },
							signal,
						),
				},
				relay,
				history: () => [],
				restoreWorkspace: actions.restoreWorkspace,
			})
			return { driver, relay }
		}

		const firstRun = makeDriver(async (step) => {
			for (const [id, which] of [
				["call_slow_a", "a"],
				["call_slow_b", "b"],
			] as const) {
				void firstRun.relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({ id, name: "mcp__srv__slow", arguments: { which } }),
					}),
				)
			}
			await Promise.all([startedA.promise, startedB.promise])
			throw new Error("Network connection lost.")
		})
		const pending = firstRun.driver.settle(first, new AbortController().signal)
		await Promise.all([startedA.promise, startedB.promise])
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 25)
		})
		const saved = storage.kv.get<Schema.JsonObject>("custom-attempt:turn:1")
		expect(saved).toMatchObject({ status: "sending" })
		expect(saved?.["inFlightTools"]).toHaveLength(2)
		void pending

		const recoveredResults: Array<NativeStepRequest["results"]> = []
		const secondRun = makeDriver(async (step) => {
			recoveredResults.push(step.results)
			return { type: "reply" as const, text: "Recovered both." }
		})
		const recovered = await secondRun.driver.settle(first, new AbortController().signal)
		expect(recovered).toMatchObject({ ok: true, reply: { text: "Recovered both." } })
		expect(execute).toHaveBeenCalledTimes(2)
		expect(recoveredResults[0]?.map((r) => r.id).sort()).toEqual(["call_slow_a", "call_slow_b"])
		expect(
			recoveredResults[0]?.every((r) => r.isError && r.text.includes("may have changed")),
		).toBe(true)
	})

	it("recovers legacy singular tool and paused KV cursors cleanly", async () => {
		const session = "sess_00000000000000000000000000000024"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			() => false,
			() => calls,
			() => true,
		)
		const first: HarnessTurnRequest = {
			harness: "codex",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: null,
			text: "Legacy cursor.",
			unpublishedOperationIds: [],
		}
		// Seed a pre-Epic-4 singular status="tool" cursor directly in KV.
		storage.kv.put("custom-attempt:turn:1", {
			status: "tool",
			progress: {
				prompt: {
					session_id: session,
					turn: 1,
					provider: "openai",
					model: "gpt-5.4",
					input: "Legacy cursor.",
					instructions: "Handle legacy cursor.",
					history: [],
					tools: [{ name: "mcp__srv__echo", description: "Echo", parameters: { type: "object" } }],
					tool_results: [],
				},
				results: [],
			},
			call: {
				type: "tool_call",
				id: "call_legacy_1",
				name: "mcp__srv__echo",
				arguments: { text: "hi" },
			},
		})
		const received: Array<NativeStepRequest["results"]> = []
		const driver = openNativeHarness({
			nativeWorkspaceDir: "/workspace",
			harness: "codex",
			binding: {
				format: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				endpoint: new URL("https://api.openai.com/v1/responses"),
				headers: { authorization: "Bearer test" },
			},
			pricing: providerModelPrice("openai", "gpt-5.4"),
			send: async (step) => {
				received.push(step.results)
				return { type: "reply" as const, text: "Recovered legacy cursor." }
			},
			ctx: fakeCtx(storage, session),
			first,
			tools: {
				list: async () => [
					{ name: "mcp__srv__echo", description: "Echo", parameters: { type: "object" } },
				],
				call: (turn, call, signal) =>
					actions.invoke(
						turn,
						call,
						{
							name: "echo",
							server: "srv",
							awaits: null,
							execute: async (input) => ({
								content: [{ type: "text" as const, text: `legacy:${String(input["text"])}` }],
								isError: false,
							}),
						},
						signal,
					),
			},
			relay,
			history: () => [],
			restoreWorkspace: actions.restoreWorkspace,
		})
		const outcome = await driver.settle(first, new AbortController().signal)
		expect(outcome).toMatchObject({ ok: true, reply: { text: "Recovered legacy cursor." } })
		expect(received[0]).toEqual([
			{
				id: "call_legacy_1",
				name: "mcp__srv__echo",
				arguments: { text: "hi" },
				text: "legacy:hi",
				isError: false,
			},
		])
	})

	it("propagates readOnlyHint only on proven read-only tools and restores images for multiple parallel failed Claude tools", async () => {
		const session = "sess_00000000000000000000000000000025"
		const { storage } = memoryStorage()
		const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
		const relay = makeNativeRelay({ session, storage, record })
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			() => false,
			() => calls,
			() => true,
		)
		const pngA =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII="
		const pngB =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
		const first: HarnessTurnRequest = {
			harness: "claude-code",
			operationId: "turn:1",
			turn: 1,
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
			system: null,
			text: "Call two read-only image tools.",
			unpublishedOperationIds: [],
		}
		const captured: Array<Schema.JsonObject> = []
		let offeredStepTools: NativeStepRequest["tools"] = []
		let listedTools: Array<{ name: string; annotations?: Schema.JsonObject }> | undefined
		const mcpReplies: Array<{ text: string | undefined; isError: boolean | undefined }> = []
		let modelStatus = 0
		let readAliasName = ""
		let mutateAliasName = ""
		const send = vi.fn(async (step: NativeStepRequest) => {
			offeredStepTools = step.tools
			const aliases = nativeToolAliases(step.tools)
			const readAlias = aliases.find((t) => t.name === "mcp__srv__read_img")!
			const mutateAlias = aliases.find((t) => t.name === "mcp__srv__mutate")!
			readAliasName = readAlias.alias
			mutateAliasName = mutateAlias.alias
			const [preflight1, preflight2] = await Promise.all([
				relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							id: "toolu_img_1",
							name: "mcp__srv__read_img",
							arguments: { slot: "a" },
						}),
					}),
				),
				relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							id: "toolu_img_2",
							name: "mcp__srv__read_img",
							arguments: { slot: "b" },
						}),
					}),
				),
			])
			if (preflight1.status !== 200 || preflight2.status !== 200) {
				throw new Error(`Unexpected preflight status: ${preflight1.status}/${preflight2.status}`)
			}
			// Verify /mcp tools/list sets readOnlyHint ONLY on read_img, NOT on mutate.
			const listRes = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
				}),
			)
			const listed = (await listRes.json()) as {
				result?: { tools?: Array<{ name: string; annotations?: Schema.JsonObject }> }
			}
			listedTools = listed.result?.tools

			// Verify /mcp tools/call looks up BOTH results by callId (not just .at(-1)).
			for (const [reqId, toolUseId] of [
				[2, "toolu_img_1"],
				[3, "toolu_img_2"],
			] as const) {
				const callRes = await relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
							accept: "application/json, text/event-stream",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: reqId,
							method: "tools/call",
							params: {
								name: readAlias.alias,
								arguments: {},
								_meta: { "claudecode/toolUseId": toolUseId },
							},
						}),
					}),
				)
				const parsed = (await callRes.json()) as {
					result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
				}
				mcpReplies.push({
					text: parsed.result?.content?.find((part) => part.type === "text")?.text,
					isError: parsed.result?.isError,
				})
			}

			// Next Anthropic continuation carries BOTH failed tool_results in ONE user message.
			const modelRes = await relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${step.relayToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: "claude-sonnet-4-6",
						max_tokens: 512,
						stream: true,
						messages: [
							{ role: "user", content: "Call two read-only image tools." },
							{
								role: "assistant",
								content: [
									{
										type: "tool_use",
										id: "toolu_img_1",
										name: `mcp__checkfu__${readAlias.alias}`,
										input: { slot: "a" },
									},
									{
										type: "tool_use",
										id: "toolu_img_2",
										name: `mcp__checkfu__${readAlias.alias}`,
										input: { slot: "b" },
									},
								],
							},
							{
								role: "user",
								content: [
									{
										type: "tool_result",
										tool_use_id: "toolu_img_1",
										content: "Fail A",
										is_error: true,
									},
									{
										type: "tool_result",
										tool_use_id: "toolu_img_2",
										content: "Fail B",
										is_error: true,
									},
								],
							},
						],
						tools: [],
					}),
				}),
			)
			modelStatus = modelRes.status
			await modelRes.text()
			return { type: "reply" as const, text: "Both failed images restored." }
		})
		const driver = openNativeHarness({
			nativeWorkspaceDir: "/workspace",
			harness: "claude-code",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				endpoint: new URL("https://api.anthropic.com/v1/messages"),
				headers: { "x-api-key": "test" },
				fetch: async (_input, init) => {
					captured.push(JSON.parse(String(init?.body ?? "{}")) as Schema.JsonObject)
					return anthropicSse({ text: "Both failed images restored." })
				},
			},
			pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
			send,
			ctx: fakeCtx(storage, session),
			first,
			tools: {
				list: async () => [
					{
						name: "mcp__srv__read_img",
						description: "Read image",
						parameters: { type: "object" },
						readOnlyHint: true,
					},
					{
						name: "mcp__srv__mutate",
						description: "Mutate state",
						parameters: { type: "object" },
					},
				],
				call: (turn, call, signal) =>
					actions.invoke(
						turn,
						call,
						{
							name: "read_img",
							server: "srv",
							awaits: null,
							execute: async (input) => ({
								content: [
									{
										type: "image" as const,
										data: input["slot"] === "a" ? pngA : pngB,
										mimeType: "image/png",
									},
									{ type: "text" as const, text: input["slot"] === "a" ? "Fail A" : "Fail B" },
								],
								isError: true,
							}),
						},
						signal,
					),
			},
			relay,
			history: () => [],
			restoreWorkspace: actions.restoreWorkspace,
			stepToolImages: actions.stepToolImages,
		})
		const outcome = await driver.settle(first, new AbortController().signal)
		expect(outcome).toMatchObject({ ok: true, reply: { text: "Both failed images restored." } })
		expect(offeredStepTools.find((t) => t.name === "mcp__srv__read_img")?.readOnlyHint).toBe(true)
		expect(
			offeredStepTools.find((t) => t.name === "mcp__srv__mutate")?.readOnlyHint,
		).toBeUndefined()
		expect(listedTools?.find((t) => t.name === readAliasName)?.annotations).toEqual({
			readOnlyHint: true,
		})
		expect(listedTools?.find((t) => t.name === mutateAliasName)?.annotations).toBeUndefined()
		expect(mcpReplies).toEqual([
			{ text: "Fail A", isError: true },
			{ text: "Fail B", isError: true },
		])
		expect(modelStatus).toBe(200)
		expect(captured).toHaveLength(1)
		const serialized = JSON.stringify(captured[0]?.["messages"])
		expect(serialized).toContain(pngA)
		expect(serialized).toContain(pngB)
	})
})
