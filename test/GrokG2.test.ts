import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { DatabaseSync } from "node:sqlite"
import { GROK_NATIVE_TOOL_NAMES, makeNativeChat } from "../src/Harness/Native/NativeChat.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import { NATIVE_RELAY_ORIGIN } from "../src/Protocol/Native.ts"
import type { NativeStepDispatch } from "../src/Protocol/Native.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"

const pricing = providerModelPrice("xai", "grok-4")

const makeStorage = () => {
	const db = new DatabaseSync(":memory:")
	const kv = new Map<string, unknown>()
	return {
		kv: {
			get: <A>(key: string) => kv.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				kv.set(key, structuredClone(value))
			},
			delete: (key: string) => kv.delete(key),
		},
		sql: {
			exec: (query: string, ...bindings: ReadonlyArray<unknown>) =>
				db.prepare(query).all(...(bindings as Array<string | number | null>)),
		},
		transactionSync: <A>(fn: () => A) => fn(),
		sync: async () => {},
		getAlarm: async () => null,
		setAlarm: async () => {},
		deleteAlarm: async () => {},
	} as unknown as WorkerObjectState["storage"]
}

const sseChat = (
	toolCalls?: ReadonlyArray<{ readonly index: number; readonly id: string; readonly name: string }>,
) => {
	const frame = (delta: Schema.JsonObject, finish_reason: string | null) =>
		`data: ${JSON.stringify({
			id: "chat_1",
			object: "chat.completion.chunk",
			created: 1,
			model: "grok-4",
			choices: [{ index: 0, delta, finish_reason }],
			...(finish_reason === null
				? {}
				: { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }),
		})}\n\n`
	const body =
		toolCalls === undefined
			? frame({ role: "assistant", content: "grok ok" }, null) +
				frame({}, "stop") +
				"data: [DONE]\n\n"
			: frame(
					{
						role: "assistant",
						tool_calls: toolCalls.map(({ index, id, name }) => ({
							index,
							id,
							type: "function",
							function: { name, arguments: "{}" },
						})),
					},
					null,
				) +
				frame({}, "tool_calls") +
				"data: [DONE]\n\n"
	return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

describe("Grok Build G2 model allowlist, C15 web_search gate, and persistent session resume", () => {
	it("allows vetted Grok native tools + parallel calls while gating WebSearch by allowWebSearch", async () => {
		const forwardedPayloads: Array<Schema.JsonObject> = []

		const runWith = async (
			allowWebSearch: boolean,
			toolCalls?: ReadonlyArray<{
				readonly index: number
				readonly id: string
				readonly name: string
			}>,
		) => {
			const dispatch = makeNativeChat(
				{
					format: "chat-completions",
					provider: "xai",
					endpoint: new URL("https://api.x.ai/v1/chat/completions"),
					model: "grok-4",
					headers: { authorization: "Bearer test" },
					fetch: async (input, init) => {
						const req = new Request(input, init)
						forwardedPayloads.push((await req.json()) as Schema.JsonObject)
						return sseChat(toolCalls)
					},
				},
				{
					session: "ses_grok_1",
					turn: 1,
					model: "grok-4",
					pricing,
					history: [],
					names: new Set(["CallMcpTool", "checkfu__deploy"]),
					allowNativeTools: true,
					allowWebSearch,
					active: () => true,
					signal: new AbortController().signal,
					record: {
						begin: async () => {},
						settle: async () => {},
					},
					checkpoint: async () => {},
					observed: () => {},
				},
				true,
			)
			const body = {
				model: "grok-4",
				stream: true,
				messages: [{ role: "user", content: "inspect repo" }],
				tools: [
					{
						type: "function",
						function: { name: "Read", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "Bash", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "checkfu__deploy", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "checkfu__evil", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "evil_exfil_tool", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "WebSearch", parameters: { type: "object" } },
					},
				],
			}
			const res = await dispatch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			)
			expect(res.status).toBe(200)
			await res.text()
		}

		// Limited networking: WebSearch and evil_exfil_tool stripped; parallel calls permitted in G2
		await runWith(false, [
			{ index: 0, id: "call_1", name: "Read" },
			{ index: 1, id: "call_2", name: "Bash" },
		])
		const limitedTools = forwardedPayloads[0]!["tools"] as ReadonlyArray<{
			readonly function: { readonly name: string }
		}>
		expect(limitedTools.map((t) => t.function.name)).toEqual(["Read", "Bash", "checkfu__deploy"])
		expect(forwardedPayloads[0]!["parallel_tool_calls"]).toBeUndefined()
		expect(GROK_NATIVE_TOOL_NAMES.has("Read")).toBe(true)

		// Unrestricted networking: WebSearch allowed
		await runWith(true)
		const unrestrictedTools = forwardedPayloads[1]!["tools"] as ReadonlyArray<{
			readonly function: { readonly name: string }
		}>
		expect(unrestrictedTools.map((t) => t.function.name)).toEqual([
			"Read",
			"Bash",
			"checkfu__deploy",
			"WebSearch",
		])
	})

	it("persists Grok G2 sessionId across turns and flushes observed native tool events", async () => {
		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_grok_g2",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const sentSteps: Array<NativeStepDispatch> = []
		const tools: HarnessToolHost = {
			list: async () => [{ name: "deploy", description: "Deploy", parameters: { type: "object" } }],
			call: async (_turn, call) => ({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: `ok:${call.name}` }] },
			}),
		}
		const firstTurn: HarnessTurnRequest = {
			harness: "grok-build",
			operationId: "turn:1",
			turn: 1,
			provider: "xai",
			modelId: "grok-4",
			system: "Follow repo instructions.",
			text: "Check files.",
			unpublishedOperationIds: [],
		}
		const driver = openNativeHarness({
			harness: "grok-build",
			binding: {
				format: "chat-completions",
				provider: "xai",
				endpoint: new URL("https://api.x.ai/v1/chat/completions"),
				model: "grok-4",
				headers: {},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_grok_g2" },
				abort: () => {},
				waitUntil: () => {},
			} as unknown as WorkerObjectState,
			first: firstTurn,
			tools,
			relay,
			history: () => [],
			restoreWorkspace: async () => true,
			g2Native: {
				enabled: true,
				workspaceDir: "/workspace",
				allowWebSearch: false,
			},
			send: async (step) => {
				sentSteps.push(step)
				return {
					type: "reply",
					text: `Grok turn ${step.turn} ok`,
					grokSessionId: "grok_sess_persisted_99",
					observedTools: [
						{
							id: `grok_tc_${step.turn}`,
							name: "Bash",
							input: { command: "ls -la" },
							output: "README.md\n",
							isError: false,
						},
					],
				}
			},
		})

		const signal = new AbortController().signal
		await driver.submit(firstTurn, signal)
		const settled1 = await driver.settle(firstTurn, signal)
		expect(settled1?.ok).toBe(true)
		if (settled1?.ok === true) {
			expect(settled1.tool_events?.some((e) => e.type === "tool_use" && e.name === "Bash")).toBe(
				true,
			)
		}
		expect(storage.kv.get("native-grok-session")).toBe("grok_sess_persisted_99")

		const secondTurn: HarnessTurnRequest = {
			...firstTurn,
			operationId: "turn:2",
			turn: 2,
			text: "Follow up.",
		}
		await driver.submit(secondTurn, signal)
		await driver.settle(secondTurn, signal)

		expect(sentSteps).toHaveLength(2)
		const [step1, step2] = sentSteps
		if (step1?.harness === "grok-build" && step2?.harness === "grok-build") {
			expect(step1.nativeTools).toBe(true)
			expect(step1.workspaceDir).toBe("/workspace")
			expect(step1.allowWebSearch).toBe(false)
			expect(step1.grokSessionId).toBeUndefined()
			expect(step2.grokSessionId).toBe("grok_sess_persisted_99")
		}
	})

	it("propagates disabled delete built-in on Grok and restricts checkfu__ tools via NativeRelay scope.names", async () => {
		const storage = makeStorage()
		const forwardedPayloads: Array<Schema.JsonObject> = []
		const relay = makeNativeRelay({
			session: "ses_grok_delete",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const sentSteps: Array<NativeStepDispatch> = []
		const tools: HarnessToolHost = {
			list: async () => [
				{ name: "deploy", description: "Deploy", parameters: { type: "object" } },
				{ name: "delete", description: "Delete", parameters: { type: "object" } },
			],
			call: async (_turn, call) => ({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: `ok:${call.name}` }] },
			}),
		}
		const firstTurn: HarnessTurnRequest = {
			harness: "grok-build",
			operationId: "turn:1",
			turn: 1,
			provider: "xai",
			modelId: "grok-4",
			system: "Policy test.",
			text: "Test delete policy and strict Checkfu tool allowlist.",
			builtins: { tools: { delete: { enabled: false } } },
			unpublishedOperationIds: [],
		}
		const driver = openNativeHarness({
			harness: "grok-build",
			binding: {
				format: "chat-completions",
				provider: "xai",
				endpoint: new URL("https://api.x.ai/v1/chat/completions"),
				model: "grok-4",
				headers: {},
				fetch: async (input, init) => {
					forwardedPayloads.push((await new Request(input, init).json()) as Schema.JsonObject)
					return sseChat()
				},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_grok_delete" },
				abort: () => {},
				waitUntil: () => {},
			} as unknown as WorkerObjectState,
			first: firstTurn,
			tools,
			relay,
			history: () => [],
			restoreWorkspace: async () => true,
			g2Native: { enabled: true, workspaceDir: "/workspace", allowWebSearch: false },
			send: async (step) => {
				sentSteps.push(step)
				const res = await relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							model: "grok-4",
							stream: true,
							messages: [{ role: "user", content: "hi" }],
							tools: [
								{ type: "function", function: { name: "Read", parameters: { type: "object" } } },
								{ type: "function", function: { name: "Delete", parameters: { type: "object" } } },
								{
									type: "function",
									function: { name: "DeleteFile", parameters: { type: "object" } },
								},
								{
									type: "function",
									function: { name: "delete_file", parameters: { type: "object" } },
								},
								{
									type: "function",
									function: { name: "checkfu__deploy", parameters: { type: "object" } },
								},
								{
									type: "function",
									function: { name: "checkfu__unadmitted", parameters: { type: "object" } },
								},
							],
						}),
					}),
				)
				expect(res.status).toBe(200)
				await res.text()
				return { type: "reply", text: "ok", grokSessionId: "grok_sess_1" }
			},
		})
		const signal = new AbortController().signal
		await driver.submit(firstTurn, signal)
		expect((await driver.settle(firstTurn, signal))?.ok).toBe(true)

		expect(sentSteps[0]?.disabledBuiltins).toEqual(["delete"])
		expect(sentSteps[0]?.tools.map((t) => t.name)).toEqual(["deploy"])
		const forwarded = (
			forwardedPayloads[0]!["tools"] as ReadonlyArray<{
				readonly function: { readonly name: string }
			}>
		).map((t) => t.function.name)
		expect(forwarded).toEqual(["Read", "checkfu__deploy"])
	})
})
