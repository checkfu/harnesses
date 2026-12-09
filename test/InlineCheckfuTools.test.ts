import { describe, expect, it, vi } from "vitest"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import {
	providerModelPrice,
	WEB_SEARCH_REQUEST_MICRO_USD,
} from "../src/Harness/ProviderModelUsage.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import {
	NATIVE_RELAY_ORIGIN,
	nativeToolAliases,
	type NativeStepRequest,
} from "../src/Protocol/Native.ts"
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
		const execute = vi.fn(async (args: Record<string, unknown>) => ({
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
		const makeDriver = (send: (step: NativeStepRequest) => Promise<any>) => {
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
		let relay1!: ReturnType<typeof makeNativeRelay>
		const firstRun = makeDriver(async (step) => {
			void relay1.fetch(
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
			await new Promise<never>(() => {})
		})
		relay1 = firstRun.relay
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
		const capturedPayloads: Array<Record<string, unknown>> = []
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
								: input instanceof Request
									? await input.text()
									: ""
						capturedPayloads.push(JSON.parse(raw) as Record<string, unknown>)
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
})
