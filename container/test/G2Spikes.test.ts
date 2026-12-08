import { client, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import type { NewSessionRequest, NewSessionResponse } from "@agentclientprotocol/sdk"
import { query } from "@anthropic-ai/claude-agent-sdk"
import type {
	HookCallback,
	Options,
	SDKResultSuccess,
	SDKUserMessage,
	SessionKey,
	SessionStore,
	SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk"
import { CodexAppServerClient } from "@jaminzhou/codex-app-server-client"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { startFakeOpenAIResponsesServer } from "../../src/Testing/OpenAIResponses.ts"
import { runAcpProcess } from "../src/AcpProcess.ts"

const execFileAsync = promisify(execFile)
const codexPath = fileURLToPath(
	new URL("./bin/codex.js", import.meta.resolve("@openai/codex/package.json")),
)
const grokExecutable = process.env["CHECKFU_GROK_BUILD_BIN"]
const antigravityPython = process.env["CHECKFU_ANTIGRAVITY_PYTHON"]

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const decodeObject = Schema.decodeUnknownSync(Schema.JsonObject)
const decodeThreadId = Schema.decodeUnknownSync(
	Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) }),
)

const sendJson = (response: ServerResponse, value: unknown) => {
	response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value))
}

const streamAnthropic = (
	response: ServerResponse,
	model: string,
	action:
		| { readonly kind: "text"; readonly text: string }
		| {
				readonly kind: "tool_use"
				readonly id: string
				readonly name: string
				readonly input: Schema.JsonObject
		  },
) => {
	const usage = { input_tokens: 16, output_tokens: 8 }
	const emit = (type: string, body: Schema.JsonObject = {}) => {
		response.write(`event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, body))}\n\n`)
	}
	response.writeHead(200, { "content-type": "text/event-stream" })
	emit("message_start", {
		message: {
			id: action.kind === "text" ? "msg_spike_final" : `msg_${action.id}`,
			type: "message",
			model,
			role: "assistant",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage,
		},
	})
	emit("content_block_start", {
		index: 0,
		content_block:
			action.kind === "text"
				? { type: "text", text: "" }
				: { type: "tool_use", id: action.id, name: action.name, input: {} },
	})
	emit("content_block_delta", {
		index: 0,
		delta:
			action.kind === "text"
				? { type: "text_delta", text: action.text }
				: { type: "input_json_delta", partial_json: JSON.stringify(action.input) },
	})
	emit("content_block_stop", { index: 0 })
	emit("message_delta", {
		delta: {
			stop_reason: action.kind === "text" ? "end_turn" : "tool_use",
			stop_sequence: null,
		},
		usage,
	})
	emit("message_stop")
	response.end()
}

const collectFiles = async (root: string): Promise<Array<string>> => {
	const entries = await readdir(root, { withFileTypes: true })
	const found: Array<string> = []
	for (const entry of entries) {
		const full = join(root, entry.name)
		if (entry.isDirectory()) {
			found.push(...(await collectFiles(full)))
		} else {
			found.push(full)
		}
	}
	return found
}

await it(
	"Spike S3 (Claude Code): claude_code preset + append, native Read, WebSearch C15 block, SessionStore + solo defer resume",
	{ timeout: 90_000 },
	async () => {
		const model = "claude-sonnet-4-6"
		const token = "spike-claude-token"
		const sessionId = randomUUID()
		const mcpAlias = "approve_deploy"
		const mcpFullName = `mcp__checkfu__${mcpAlias}`
		const readCallId = "toolu_spike_read"
		const mcpCallId = "toolu_spike_mcp"
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-spike-claude-"))
		const cwd = join(fixture, "workspace")
		const configDir = join(fixture, "config")
		await mkdir(cwd, { recursive: true })
		await mkdir(configDir, { recursive: true })
		const targetFile = join(cwd, "note.txt")
		await writeFile(targetFile, "native-read-ok\n", "utf8")

		const storeEntries = new Map<string, Array<SessionStoreEntry>>()
		const keyOf = (key: SessionKey) => JSON.stringify(key)
		const sessionStore: SessionStore = {
			append: async (key, batch) => {
				storeEntries.set(keyOf(key), [...(storeEntries.get(keyOf(key)) ?? []), ...batch])
			},
			load: async (key) => storeEntries.get(keyOf(key)) ?? null,
		}

		let modelTurn = 0
		let mcpCalls = 0
		const failures: Array<unknown> = []
		const server = createServer((request, response) => {
			void (async () => {
				assert.equal(request.headers.authorization, `Bearer ${token}`)
				const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
				if (pathname === "/mcp" && request.method === "GET") {
					response.writeHead(405).end()
					return
				}
				const raw = await text(request)
				const body = decodeJson(raw)
				if (pathname === "/mcp") {
					if (body["id"] === undefined) {
						response.writeHead(202).end()
						return
					}
					switch (body["method"]) {
						case "ping":
							sendJson(response, { jsonrpc: "2.0", id: body["id"], result: {} })
							return
						case "initialize":
							sendJson(response, {
								jsonrpc: "2.0",
								id: body["id"],
								result: {
									protocolVersion: "2025-03-26",
									capabilities: { tools: {} },
									serverInfo: { name: "checkfu", version: "1" },
								},
							})
							return
						case "tools/list":
							sendJson(response, {
								jsonrpc: "2.0",
								id: body["id"],
								result: {
									tools: [
										{
											name: mcpAlias,
											description: "Approve a deployment through Checkfu.",
											inputSchema: {
												type: "object",
												properties: { target: { type: "string" } },
												required: ["target"],
											},
										},
									],
								},
							})
							return
						case "tools/call": {
							mcpCalls += 1
							const params = decodeObject(body["params"])
							assert.equal(params["name"], mcpAlias)
							sendJson(response, {
								jsonrpc: "2.0",
								id: body["id"],
								result: {
									content: [{ type: "text", text: "deploy-approved-by-do" }],
									isError: false,
								},
							})
							return
						}
						default:
							sendJson(response, {
								jsonrpc: "2.0",
								id: body["id"],
								error: { code: -32_601, message: "Method not found" },
							})
							return
					}
				}
				assert.equal(pathname, "/v1/messages")
				const tools = Array.isArray(body["tools"]) ? body["tools"] : []
				const toolNames = tools
					.map((tool) =>
						tool !== null && typeof tool === "object" && "name" in tool ? tool.name : undefined,
					)
					.filter((name): name is string => typeof name === "string")
				assert.ok(
					toolNames.includes("Read"),
					`Expected native Read in tools: ${toolNames.join(",")}`,
				)
				assert.ok(toolNames.includes(mcpFullName), `Expected ${mcpFullName} in tools`)
				assert.ok(!toolNames.includes("WebSearch"), "WebSearch must be omitted when disallowed")
				assert.ok(
					raw.includes("APPENDED_CHECKFU_INSTRUCTION"),
					"Expected appended Checkfu instruction",
				)
				modelTurn += 1
				if (modelTurn === 1) {
					streamAnthropic(response, model, {
						kind: "tool_use",
						id: readCallId,
						name: "Read",
						input: { file_path: targetFile },
					})
					return
				}
				if (modelTurn === 2) {
					assert.ok(
						raw.includes("native-read-ok"),
						"Expected native Read result in second model request",
					)
					streamAnthropic(response, model, {
						kind: "tool_use",
						id: mcpCallId,
						name: mcpFullName,
						input: { target: "prod" },
					})
					return
				}
				assert.ok(
					raw.includes("deploy-approved-by-do"),
					"Expected resumed MCP result in third model request",
				)
				streamAnthropic(response, model, { kind: "text", text: "spike-s3-claude-ok" })
			})().catch((error: unknown) => {
				failures.push(error)
				response.writeHead(500).end()
			})
		})
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		try {
			const address = server.address()
			assert.ok(address !== null && typeof address !== "string")
			const origin = `http://127.0.0.1:${address.port}`
			const baseOptions = (resume: boolean, beforeTool: HookCallback): Options => ({
				cwd,
				...(resume ? { resume: sessionId } : { sessionId }),
				model,
				systemPrompt: {
					type: "preset",
					preset: "claude_code",
					append: "APPENDED_CHECKFU_INSTRUCTION",
				},
				tools: { type: "preset", preset: "claude_code" },
				disallowedTools: ["WebSearch"],
				allowedTools: ["Read", mcpFullName],
				settingSources: [],
				strictMcpConfig: true,
				permissionMode: "default",
				sessionStore,
				sessionStoreFlush: "eager",
				mcpServers: {
					checkfu: {
						type: "http",
						url: new URL("/mcp", origin).href,
						headers: { Authorization: `Bearer ${token}` },
						alwaysLoad: true,
					},
				},
				hooks: { PreToolUse: [{ hooks: [beforeTool] }] },
				env: {
					HOME: configDir,
					PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
					CLAUDE_CONFIG_DIR: configDir,
					CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
					CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
					ANTHROPIC_BASE_URL: origin,
					ANTHROPIC_AUTH_TOKEN: token,
				},
			})

			// Step 1: native Read runs in-process; Checkfu MCP call defers cleanly.
			const step1Hook: HookCallback = async (input) => {
				if (input.hook_event_name !== "PreToolUse") return {}
				if (input.tool_name === mcpFullName) {
					return {
						hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" },
					}
				}
				return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
			}
			let step1Result: SDKResultSuccess | undefined
			const step1 = query({
				prompt: "Read note.txt then approve prod.",
				options: baseOptions(false, step1Hook),
			})
			try {
				for await (const msg of step1) {
					if (msg.type === "result" && msg.subtype === "success") {
						step1Result = msg
					}
				}
			} finally {
				step1.close()
			}
			assert.ok(step1Result !== undefined)
			assert.equal(step1Result.stop_reason, "tool_deferred")
			assert.equal(step1Result.deferred_tool_use?.name, mcpFullName)
			assert.equal(mcpCalls, 0, "Deferred Checkfu MCP call must not execute before approval")
			assert.ok(storeEntries.size > 0, "SessionStore must persist transcript entries")

			// Step 2: cold resume executes the Checkfu MCP call and completes the turn.
			const step2Done = Promise.withResolvers<void>()
			// oxlint-disable-next-line require-yield -- the resumed turn needs a prompt stream that ends without a message once step 2 is done.
			const resumePrompt = (async function* (): AsyncGenerator<SDKUserMessage> {
				await step2Done.promise
			})()
			const step2Hook: HookCallback = async (input) => {
				if (input.hook_event_name !== "PreToolUse") return {}
				return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
			}
			let step2Result: SDKResultSuccess | undefined
			const step2 = query({ prompt: resumePrompt, options: baseOptions(true, step2Hook) })
			try {
				for await (const msg of step2) {
					if (msg.type === "result" && msg.subtype === "success") {
						step2Result = msg
						step2Done.resolve()
					}
				}
			} finally {
				step2Done.resolve()
				step2.close()
			}
			assert.ok(step2Result !== undefined)
			assert.equal(step2Result.result, "spike-s3-claude-ok")
			assert.equal(mcpCalls, 1)
			assert.deepEqual(failures, [])
		} finally {
			server.closeAllConnections()
			await new Promise<void>((resolve) => server.close(() => resolve()))
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"Spike S3 (Codex): ephemeral:false persistence on disk + cold thread/resume + thread/inject_items",
	{ timeout: 90_000 },
	async () => {
		const token = "spike-codex-token"
		const model = "gpt-5.4"
		const providerName = "checkfu"
		const routeToken = "CHECKFU_CODEX_SPIKE_TOKEN"
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-spike-codex-"))
		const codexHome = join(fixture, "home")
		const cwd = join(fixture, "workspace")
		await mkdir(codexHome, { recursive: true })
		await mkdir(cwd, { recursive: true })

		let turnCount = 0
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames }) => {
			turnCount += 1
			assert.ok(
				!toolNames.includes("web_search"),
				"web_search must be disabled under limited networking",
			)
			if (turnCount === 1) {
				return { kind: "reply", text: "codex-turn-1-ok" }
			}
			const serialized = JSON.stringify(body.input)
			assert.ok(serialized.includes("codex-turn-1-ok"), "Resumed thread must keep turn 1 reply")
			assert.ok(
				serialized.includes("injected-checkfu-result"),
				"Resumed thread must include injected item",
			)
			return { kind: "reply", text: "codex-turn-2-ok" }
		})

		const makeClient = () => {
			const cleanEnv: NodeJS.ProcessEnv = {}
			for (const key of Object.keys(process.env)) cleanEnv[key] = undefined
			const binding = `model_providers.${providerName}`
			return new CodexAppServerClient({
				codexPath,
				cwd,
				capabilities: { experimentalApi: true },
				configOverrides: [
					`${binding}.name="Checkfu spike"`,
					`${binding}.base_url=${JSON.stringify(new URL("/v1", provider.baseUrl).href)}`,
					`${binding}.wire_api="responses"`,
					`${binding}.env_key="${routeToken}"`,
					`${binding}.requires_openai_auth=false`,
					"features.plugins=false",
					"skills.bundled.enabled=false",
				],
				env: {
					...cleanEnv,
					HOME: codexHome,
					PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
					CODEX_HOME: codexHome,
					CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: "1",
					[routeToken]: token,
				},
			})
		}

		try {
			const signal = AbortSignal.timeout(70_000)
			// Process 1: start non-ephemeral thread and complete turn 1.
			const client1 = makeClient()
			let threadId: string
			try {
				await client1.connect()
				const started = decodeThreadId(
					await client1.request(
						"thread/start",
						{
							cwd,
							model,
							modelProvider: providerName,
							sandbox: "workspace-write",
							approvalPolicy: "never",
							ephemeral: false,
							developerInstructions: "Spike S3 Codex check.",
							config: { web_search: "disabled", features: { memories: false, plugins: false } },
						},
						{ signal },
					),
				)
				threadId = started.thread.id
				const done1 = Promise.withResolvers<void>()
				client1.onNotification("turn/completed", (p) => {
					if (p.threadId === threadId) done1.resolve()
				})
				await client1.turnStart(
					{ threadId, input: [{ type: "text", text: "Turn 1", text_elements: [] }] },
					{ signal },
				)
				await done1.promise
			} finally {
				await client1.close()
			}

			// Verify rollout files were persisted under CODEX_HOME.
			const persistedFiles = await collectFiles(codexHome)
			assert.ok(persistedFiles.length > 0, "Expected persistent Codex rollout files in CODEX_HOME")

			// Process 2: cold resume via thread/resume + thread/inject_items.
			const client2 = makeClient()
			try {
				await client2.connect()
				const resumed = decodeThreadId(
					await client2.request(
						"thread/resume",
						{
							threadId,
							cwd,
							model,
							modelProvider: providerName,
							sandbox: "workspace-write",
							approvalPolicy: "never",
							config: { web_search: "disabled", features: { memories: false, plugins: false } },
						},
						{ signal },
					),
				)
				assert.equal(resumed.thread.id, threadId)
				await client2.request(
					"thread/inject_items",
					{
						threadId,
						items: [
							{
								type: "function_call",
								call_id: "call_spike_1",
								name: "checkfu_wait_tool",
								arguments: JSON.stringify({ id: "42" }),
							},
							{
								type: "function_call_output",
								call_id: "call_spike_1",
								output: "injected-checkfu-result",
							},
						],
					},
					{ signal },
				)
				const done2 = Promise.withResolvers<string>()
				let lastText = ""
				client2.onNotification("item/completed", (p) => {
					if (p.threadId === threadId && p.item.type === "agentMessage") {
						lastText = p.item.text
					}
				})
				client2.onNotification("turn/completed", (p) => {
					if (p.threadId === threadId) done2.resolve(lastText)
				})
				await client2.turnStart(
					{
						threadId,
						input: [
							{ type: "text", text: "Continue with the injected result.", text_elements: [] },
						],
					},
					{ signal },
				)
				const reply2 = await done2.promise
				assert.equal(reply2, "codex-turn-2-ok")
				assert.equal(turnCount, 2)
			} finally {
				await client2.close()
			}
		} finally {
			await provider.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"Spike S3 (Grok Build): ACP native capabilities and session persistence probe",
	{ skip: grokExecutable === undefined, timeout: 60_000 },
	async () => {
		assert.ok(grokExecutable)
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-spike-grok-"))
		const home = join(fixture, "home")
		const profile = join(home, ".grok")
		const cwd = join(fixture, "workspace")
		await mkdir(profile, { recursive: true, mode: 0o700 })
		await mkdir(cwd, { recursive: true })
		await writeFile(
			join(profile, "config.toml"),
			[
				"[models]",
				'default = "checkfu"',
				"[model.checkfu]",
				'model = "fixture/grok"',
				'base_url = "http://127.0.0.1:1/v1"',
				'api_backend = "chat_completions"',
				'env_key = "CHECKFU_GROK_SPIKE_TOKEN"',
				"max_retries = 0",
				"supports_backend_search = false",
				"[cli]",
				"auto_update = false",
				"use_leader = false",
				"[features]",
				'telemetry = "off"',
				"",
			].join("\n"),
			{ mode: 0o600 },
		)
		try {
			const app = client()
				.onRequest("session/request_permission", ({ params }) => {
					const allow = params.options.find(({ kind }) => kind === "allow_once")
					return {
						outcome:
							allow === undefined
								? { outcome: "cancelled" }
								: { outcome: "selected", optionId: allow.optionId },
					}
				})
				.onNotification("session/update", () => {})

			const observed = await runAcpProcess(
				{
					executable: grokExecutable,
					args: ["--disable-web-search", "agent", "--no-leader", "--model", "checkfu", "stdio"],
					cwd,
					env: {
						HOME: home,
						GROK_HOME: profile,
						PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
						GROK_MEMORY: "0",
						GROK_TITLE_REFRESH: "0",
						CHECKFU_GROK_SPIKE_TOKEN: "spike-token",
					},
					signal: AbortSignal.timeout(45_000),
				},
				app,
				async (agent) => {
					const init = await agent.request("initialize", {
						protocolVersion: PROTOCOL_VERSION,
						clientInfo: { name: "checkfu-spike", version: "1" },
					})
					const created = await agent.request<NewSessionResponse, NewSessionRequest>(
						"session/new",
						{
							cwd,
							mcpServers: [],
						},
					)
					return {
						protocolVersion: init.protocolVersion,
						agentCapabilities: init.agentCapabilities,
						sessionId: created.sessionId,
					}
				},
			)
			assert.equal(observed.protocolVersion, PROTOCOL_VERSION)
			assert.equal(typeof observed.sessionId, "string")
			assert.ok(observed.sessionId.length > 0)
			const files = await collectFiles(profile)
			assert.ok(files.length > 0, "Expected .grok profile directory state")
		} finally {
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"Spike S3 (Antigravity): SDK native capabilities and app_data_dir persistence probe",
	{ skip: antigravityPython === undefined, timeout: 60_000 },
	async () => {
		assert.ok(antigravityPython)
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-spike-antigravity-"))
		const stateDir = join(fixture, "state")
		await mkdir(stateDir, { recursive: true })
		const probe = `
import inspect, json
from google.antigravity import Agent, LocalOpenAIAgentConfig, types

caps = types.CapabilitiesConfig(mcp=True)
cfg = LocalOpenAIAgentConfig(
    model="fixture",
    base_url="http://127.0.0.1:1/v1",
    system_instructions="Spike S3",
    app_data_dir=${JSON.stringify(stateDir)},
    capabilities=caps,
    mcp_servers=[],
)
def field_names(cls):
    if hasattr(cls, "model_fields"):
        return sorted(cls.model_fields.keys())
    return sorted(inspect.signature(cls).parameters.keys())

print(json.dumps({
    "config_fields": field_names(LocalOpenAIAgentConfig),
    "capability_fields": field_names(types.CapabilitiesConfig),
    "type_names": sorted([n for n in dir(types) if not n.startswith("_")]),
    "agent_methods": sorted([n for n in dir(Agent) if not n.startswith("_")]),
    "capabilities_dump": cfg.capabilities.model_dump() if hasattr(cfg.capabilities, "model_dump") else {},
    "app_data_dir": str(cfg.app_data_dir),
}))
`
		try {
			const { stdout } = await execFileAsync(antigravityPython, ["-c", probe], {
				timeout: 30_000,
				env: { HOME: fixture, PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" },
			})
			const parsed = decodeJson(stdout.trim())
			const configFields = parsed["config_fields"]
			const capabilityFields = parsed["capability_fields"]
			assert.ok(Array.isArray(configFields) && configFields.length > 0)
			assert.ok(Array.isArray(capabilityFields) && capabilityFields.length > 0)
			assert.equal(parsed["app_data_dir"], stateDir)
			// Log exact SDK fields for PR 21 migration reference.
			console.log(
				"antigravity-spike-s3:",
				JSON.stringify({
					config_fields: configFields,
					capability_fields: capabilityFields,
					capabilities_dump: parsed["capabilities_dump"],
					agent_methods: parsed["agent_methods"],
				}),
			)
		} finally {
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
