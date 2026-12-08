import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { DatabaseSync } from "node:sqlite"
import { ANTIGRAVITY_NATIVE_TOOL_NAMES, makeNativeChat } from "../src/Harness/Native/NativeChat.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import { NATIVE_RELAY_ORIGIN } from "../src/Protocol/Native.ts"
import type { NativeStepDispatch } from "../src/Protocol/Native.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"

const pricing = providerModelPrice("openai", "gpt-5.4")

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
			id: "chat_ag_1",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-5.4",
			choices: [{ index: 0, delta, finish_reason }],
			...(finish_reason === null
				? {}
				: { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }),
		})}\n\n`
	const body =
		toolCalls === undefined
			? frame({ role: "assistant", content: "antigravity ok" }, null) +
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

describe("Antigravity G2 model allowlist, C15 web_search gate, and persistent conversation resume", () => {
	it("allows vetted Antigravity native tools + parallel calls while gating search_web by allowWebSearch", async () => {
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
					provider: "openai",
					endpoint: new URL("https://api.openai.test/v1/chat/completions"),
					model: "gpt-5.4",
					headers: { authorization: "Bearer test" },
					fetch: async (input, init) => {
						const req = new Request(input, init)
						forwardedPayloads.push((await req.json()) as Schema.JsonObject)
						return sseChat(toolCalls)
					},
				},
				{
					session: "ses_ag_1",
					turn: 1,
					model: "gpt-5.4",
					pricing,
					history: [],
					names: new Set(["call_mcp_tool"]),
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
				"antigravity",
			)
			const body = {
				model: "gpt-5.4",
				stream: true,
				messages: [{ role: "user", content: "inspect workspace" }],
				tools: [
					{
						type: "function",
						function: { name: "view_file", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "run_command", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "mcp_checkfu_deploy", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "evil_exfil_tool", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "search_web", parameters: { type: "object" } },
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

		// Limited networking: search_web and evil_exfil_tool stripped; parallel calls permitted in G2
		await runWith(false, [
			{ index: 0, id: "call_1", name: "view_file" },
			{ index: 1, id: "call_2", name: "run_command" },
		])
		const limitedTools = forwardedPayloads[0]!["tools"] as ReadonlyArray<{
			readonly function: { readonly name: string }
		}>
		expect(limitedTools.map((t) => t.function.name)).toEqual([
			"view_file",
			"run_command",
			"mcp_checkfu_deploy",
		])
		expect(forwardedPayloads[0]!["parallel_tool_calls"]).toBeUndefined()
		expect(ANTIGRAVITY_NATIVE_TOOL_NAMES.has("view_file")).toBe(true)
		expect(ANTIGRAVITY_NATIVE_TOOL_NAMES.has("create_file")).toBe(true)
		expect(ANTIGRAVITY_NATIVE_TOOL_NAMES.has("list_directory")).toBe(true)
		expect(ANTIGRAVITY_NATIVE_TOOL_NAMES.has("search_directory")).toBe(true)
		expect(ANTIGRAVITY_NATIVE_TOOL_NAMES.has("find_file")).toBe(true)

		// Unrestricted networking: search_web allowed
		await runWith(true)
		const unrestrictedTools = forwardedPayloads[1]!["tools"] as ReadonlyArray<{
			readonly function: { readonly name: string }
		}>
		expect(unrestrictedTools.map((t) => t.function.name)).toEqual([
			"view_file",
			"run_command",
			"mcp_checkfu_deploy",
			"search_web",
		])
	})

	it("persists Antigravity G2 conversationId across turns and flushes observed native tool events", async () => {
		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_ag_g2",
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
			harness: "antigravity",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: "Follow workspace instructions.",
			text: "Inspect project.",
			unpublishedOperationIds: [],
		}
		const driver = openNativeHarness({
			harness: "antigravity",
			binding: {
				format: "chat-completions",
				provider: "openai",
				endpoint: new URL("https://api.openai.test/v1/chat/completions"),
				model: "gpt-5.4",
				headers: {},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_ag_g2" },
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
					text: `Antigravity turn ${step.turn} ok`,
					antigravityConversationId: "ag_conv_persisted_77",
					observedTools: [
						{
							id: `ag_tc_${step.turn}`,
							name: "view_file",
							input: { path: "/workspace/README.md" },
							output: "# Project\n",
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
			expect(
				settled1.tool_events?.some((e) => e.type === "tool_use" && e.name === "view_file"),
			).toBe(true)
		}
		expect(storage.kv.get("native-antigravity-session")).toBe("ag_conv_persisted_77")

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
		if (step1?.harness === "antigravity" && step2?.harness === "antigravity") {
			expect(step1.nativeTools).toBe(true)
			expect(step1.workspaceDir).toBe("/workspace")
			expect(step1.allowWebSearch).toBe(false)
			expect(step1.antigravityConversationId).toBeUndefined()
			expect(step2.antigravityConversationId).toBe("ag_conv_persisted_77")
		}
	})
})
