import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { execFileSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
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
					names: new Set(["call_mcp_tool", "mcp_checkfu_deploy"]),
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
						function: { name: "mcp_checkfu_evil", parameters: { type: "object" } },
					},
					{
						type: "function",
						function: { name: "mcp__checkfu__evil", parameters: { type: "object" } },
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

	it("excludes Checkfu MCP server tool calls from observed native tool flushing while keeping native and external tools", () => {
		const scriptDir = fileURLToPath(new URL("../container/src", import.meta.url))
		const pythonProbe = `
import asyncio, importlib.util, json, os, sys, tempfile, types as pytypes

class FakeToolCall:
    def __init__(self, id, name, args, server_name=None):
        self.id = id
        self.name = name
        self.args = args
        self.server_name = server_name

class FakeToolResult:
    def __init__(self, id, name, result, server_name=None):
        self.id = id
        self.name = name
        self.result = result
        self.server_name = server_name

class FakeText:
    def __init__(self, text):
        self.text = text

class FakeStopReason:
    UNSPECIFIED = "UNSPECIFIED"
    MAX_TURNS = "MAX_TURNS"

class FakeTypes:
    ToolCall = FakeToolCall
    ToolResult = FakeToolResult
    Text = FakeText
    StopReason = FakeStopReason
    McpStreamableHttpServer = lambda **kw: kw
    CapabilitiesConfig = lambda **kw: kw

class FakeResponse:
    def __init__(self):
        self.stop_reason = FakeStopReason.MAX_TURNS
    @property
    def chunks(self):
        async def gen():
            yield FakeToolCall("c1", "codemode", {"code": "return 1"}, server_name="checkfu")
            yield FakeToolResult("c1", "codemode", "1", server_name=None)
            yield FakeToolCall("c2", "run_command", {"CommandLine": "ls"}, server_name=None)
            yield FakeToolCall("c3", "query", {"q": "docs"}, server_name="external")
        return gen()

class FakeAgent:
    def __init__(self, config):
        self.conversation_id = "conv_1"
    async def __aenter__(self):
        return self
    async def __aexit__(self, *args):
        return False
    async def chat(self, prompt):
        return FakeResponse()

google_mod = pytypes.ModuleType("google")
ag_mod = pytypes.ModuleType("google.antigravity")
ag_mod.Agent = FakeAgent
ag_mod.LocalOpenAIAgentConfig = lambda **kw: kw
ag_mod.types = FakeTypes
sys.modules["google"] = google_mod
sys.modules["google.antigravity"] = ag_mod

spec = importlib.util.spec_from_file_location("antigravity_adapter", os.path.join(sys.argv[1], "antigravity.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

reported = []
mod._report_observed_tool = lambda req, entry: reported.append(entry)

with tempfile.TemporaryDirectory() as tmp:
    req = {
        "native_mode": True,
        "allow_web_search": False,
        "state_directory": tmp,
        "model": "fixture",
        "model_url": "http://127.0.0.1/v1",
        "instructions": "test",
        "prompt": "hi",
        "observed_tool_url": "http://127.0.0.1/observed-tool",
        "observed_tool_token": "tok",
    }
    try:
        asyncio.run(mod._run_once(req, None, {"activity": False}))
    except RuntimeError:
        pass

print(json.dumps(reported))
`
		const raw = execFileSync("python3", ["-B", "-c", pythonProbe, scriptDir], { encoding: "utf8" })
		const reported = JSON.parse(raw) as ReadonlyArray<{
			readonly id: string
			readonly name: string
		}>
		expect(reported.map(({ id, name }) => ({ id, name }))).toEqual([
			{ id: "c2", name: "run_command" },
			{ id: "c3", name: "query" },
		])
	})

	it("propagates disabled and always_ask delete policy and preserves conversation across clean transient failures", async () => {
		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_ag_policy",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const sentSteps: Array<NativeStepDispatch> = []
		let mode: "ok" | "transient_fail" | "mid_tool_fail" = "ok"
		const tools: HarnessToolHost = {
			list: async (turn) =>
				turn.builtins?.tools?.["delete"]?.enabled === false
					? [{ name: "save_artifact", description: "Save", parameters: { type: "object" } }]
					: [
							{ name: "delete", description: "Delete file", parameters: { type: "object" } },
							{ name: "save_artifact", description: "Save", parameters: { type: "object" } },
						],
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
			system: "Policy test.",
			text: "Turn 1",
			builtins: { tools: { delete: { enabled: false } } },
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
				id: { name: "ses_ag_policy" },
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
				if (mode === "transient_fail") {
					throw new Error("Simulated transient upstream 503 before tool execution.")
				}
				if (mode === "mid_tool_fail") {
					await relay.fetch(
						new Request(`${NATIVE_RELAY_ORIGIN}/observed-tool`, {
							method: "POST",
							headers: {
								authorization: `Bearer ${step.relayToken}`,
								"content-type": "application/json",
							},
							body: JSON.stringify({
								id: "ag_mid_1",
								name: "run_command",
								input: { CommandLine: "echo hi" },
								output: "hi",
								isError: false,
							}),
						}),
					)
					throw new Error("Simulated failure after native tool ran.")
				}
				return {
					type: "reply",
					text: `ok:${step.turn}`,
					antigravityConversationId: "ag_conv_keep_1",
				}
			},
		})
		const signal = new AbortController().signal
		await driver.submit(firstTurn, signal)
		expect((await driver.settle(firstTurn, signal))?.ok).toBe(true)
		expect(sentSteps[0]?.disabledBuiltins).toContain("delete")
		expect(sentSteps[0]?.tools.map((t) => t.name)).toEqual(["save_artifact"])
		expect(storage.kv.get("native-antigravity-session")).toBe("ag_conv_keep_1")

		// Turn 2: delete is always_ask (disables native delete AND offers Checkfu delete),
		// and a clean transient failure before any tool work preserves the established conversation.
		mode = "transient_fail"
		const turn2: HarnessTurnRequest = {
			...firstTurn,
			operationId: "turn:2",
			turn: 2,
			text: "Turn 2",
			builtins: { tools: { delete: { policy: "always_ask" } } },
		}
		await driver.submit(turn2, signal)
		expect((await driver.settle(turn2, signal))?.ok).toBe(false)
		expect(sentSteps[1]?.disabledBuiltins).toContain("delete")
		expect(sentSteps[1]?.tools.map((t) => t.name)).toEqual(["delete", "save_artifact"])
		expect(storage.kv.get("native-antigravity-session")).toBe("ag_conv_keep_1")

		// Turn 3: mid-execution failure after an observed native tool wipes the persistent conversation.
		mode = "mid_tool_fail"
		const turn3: HarnessTurnRequest = {
			...firstTurn,
			operationId: "turn:3",
			turn: 3,
			text: "Turn 3",
		}
		await driver.submit(turn3, signal)
		expect((await driver.settle(turn3, signal))?.ok).toBe(false)
		expect(storage.kv.get("native-antigravity-session")).toBeUndefined()
	})
})
