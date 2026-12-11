import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import { runClaudeStep } from "../src/Claude.ts"

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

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
		  }
		| {
				readonly kind: "tool_uses"
				readonly calls: ReadonlyArray<{
					readonly id: string
					readonly name: string
					readonly input: Schema.JsonObject
				}>
		  },
) => {
	const usage = { input_tokens: 20, output_tokens: 10 }
	const emit = (type: string, body: Schema.JsonObject = {}) => {
		response.write(`event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, body))}\n\n`)
	}
	response.writeHead(200, { "content-type": "text/event-stream" })
	emit("message_start", {
		message: {
			id:
				action.kind === "text"
					? "msg_g2_final"
					: action.kind === "tool_use"
						? `msg_${action.id}`
						: `msg_${action.calls[0]?.id ?? "batch"}`,
			type: "message",
			model,
			role: "assistant",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage,
		},
	})
	if (action.kind === "text") {
		emit("content_block_start", {
			index: 0,
			content_block: { type: "text", text: "" },
		})
		emit("content_block_delta", {
			index: 0,
			delta: { type: "text_delta", text: action.text },
		})
		emit("content_block_stop", { index: 0 })
	} else {
		const calls = action.kind === "tool_use" ? [action] : action.calls
		for (const [index, call] of calls.entries()) {
			emit("content_block_start", {
				index,
				content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
			})
			emit("content_block_delta", {
				index,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
			})
			emit("content_block_stop", { index })
		}
	}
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

await it(
	"Claude Code G2 executes native Read, captures observedTools, blocks WebSearch under limited networking, and persists SessionStore across turns",
	{ timeout: 90_000 },
	async () => {
		const model = "claude-sonnet-4-6"
		const token = "g2-claude-token"
		const sessionId = randomUUID()
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-claude-g2-"))
		const workspaceDir = join(fixture, "workspace")
		const homeDir = join(fixture, "home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(homeDir, { recursive: true })
		const targetFile = join(workspaceDir, "hello.txt")
		await writeFile(targetFile, "hello-from-g2-sandbox\n", "utf8")

		const entries = new Map<string, Array<SessionStoreEntry>>()
		const keyOf = (key: SessionKey) => JSON.stringify(key)
		const transcript: SessionStore = {
			append: async (key, batch) => {
				entries.set(keyOf(key), [...(entries.get(keyOf(key)) ?? []), ...batch])
			},
			load: async (key) => entries.get(keyOf(key)) ?? null,
		}

		let modelTurn = 0
		const observedToolNamesInRequests: Array<ReadonlyArray<string>> = []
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
					const method = body["method"]
					if (method === "initialize") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: {
								protocolVersion: "2025-03-26",
								capabilities: { tools: {} },
								serverInfo: { name: "checkfu", version: "2" },
							},
						})
						return
					}
					if (method === "tools/list") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: {
								tools: [
									{
										name: "checkfu_ping",
										description: "Ping Checkfu MCP.",
										inputSchema: { type: "object", properties: {} },
									},
								],
							},
						})
						return
					}
					if (method === "tools/call") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: { content: [{ type: "text", text: "pong-live-mcp" }], isError: false },
						})
						return
					}
					sendJson(response, { jsonrpc: "2.0", id: body["id"], result: {} })
					return
				}
				if (pathname === "/observed-tool" && request.method === "POST") {
					response.writeHead(204).end()
					return
				}
				if (pathname === "/checkfu-tool" && request.method === "POST") {
					sendJson(response, { kind: "paused" })
					return
				}
				assert.equal(pathname, "/v1/messages")
				const tools = Array.isArray(body["tools"])
					? (body["tools"] as ReadonlyArray<Schema.JsonObject>).map((t) => String(t["name"] ?? ""))
					: []
				observedToolNamesInRequests.push(tools)
				assert.equal(tools.includes("Read"), true)
				assert.equal(tools.includes("WebSearch"), false)
				for (const disallowed of ["Agent", "Task", "TaskOutput", "TaskStop"]) {
					assert.equal(tools.includes(disallowed), false, `Expected ${disallowed} to be disallowed`)
				}

				modelTurn += 1
				if (modelTurn === 1) {
					streamAnthropic(response, model, {
						kind: "tool_use",
						id: "toolu_g2_read",
						name: "Read",
						input: { file_path: targetFile },
					})
					return
				}
				if (modelTurn === 2) {
					streamAnthropic(response, model, {
						kind: "tool_use",
						id: "toolu_g2_mcp",
						name: "mcp__checkfu__checkfu_ping",
						input: {},
					})
					return
				}
				if (modelTurn === 3) {
					assert.ok(raw.includes("hello-from-g2-sandbox"))
					assert.ok(raw.includes("pong-live-mcp"))
					streamAnthropic(response, model, { kind: "text", text: "Turn 1 complete." })
					return
				}
				// Turn 2 resumed from persistent SessionStore must carry prior context!
				assert.ok(raw.includes("Turn 1 complete."))
				streamAnthropic(response, model, { kind: "text", text: "Turn 2 resumed cleanly." })
			})()
		})

		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		assert.ok(address !== null && typeof address !== "string")
		const relay = { origin: `http://127.0.0.1:${address.port}`, token }

		try {
			const turn1 = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Append Checkfu G2 instructions.",
				sessionId,
				resume: false,
				input: { type: "prompt", text: "Read hello.txt and call checkfu_ping." },
				relay,
				toolAliases: new Map([["checkfu_ping", "checkfu_ping"]]),
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					homeDir,
				},
			})
			assert.equal(turn1.type, "reply")
			assert.equal(turn1.text, "Turn 1 complete.")
			assert.ok(
				turn1.observedTools?.some(
					(t) => t.name === "Read" && t.output.includes("hello-from-g2-sandbox"),
				),
				"Expected PostToolUse to capture native Read in observedTools",
			)

			// Turn 2 resumes the persistent SessionStore across turns
			const turn2 = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Append Checkfu G2 instructions.",
				sessionId,
				resume: true,
				input: { type: "prompt", text: "Confirm prior turn." },
				relay,
				toolAliases: new Map([["checkfu_ping", "checkfu_ping"]]),
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					homeDir,
				},
			})
			assert.equal(turn2.type, "reply")
			assert.equal(turn2.text, "Turn 2 resumed cleanly.")
		} finally {
			server.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"Claude Code defers and replays Checkfu tools when the older relay lacks inline execution",
	{ timeout: 90_000 },
	async () => {
		const model = "claude-sonnet-4-6"
		const token = "g2-claude-defer-token"
		const sessionId = randomUUID()
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-claude-defer-"))
		const workspaceDir = join(fixture, "workspace")
		const homeDir = join(fixture, "home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(homeDir, { recursive: true })
		const targetFile = join(workspaceDir, "note.txt")
		await writeFile(targetFile, "defer-workspace-data\n", "utf8")

		const entries = new Map<string, Array<SessionStoreEntry>>()
		const keyOf = (key: SessionKey) => JSON.stringify(key)
		const transcript: SessionStore = {
			append: async (key, batch) => {
				entries.set(keyOf(key), [...(entries.get(keyOf(key)) ?? []), ...batch])
			},
			load: async (key) => entries.get(keyOf(key)) ?? null,
		}

		let modelTurn = 0
		let preflightCalls = 0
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
					const method = body["method"]
					if (method === "initialize") {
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
					}
					if (method === "tools/list") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: {
								tools: [
									{
										name: "cf0_confirm_order",
										description: "Checkfu tool confirm_order.",
										inputSchema: { type: "object", properties: {} },
									},
								],
							},
						})
						return
					}
					if (method === "tools/call") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: { content: [{ type: "text", text: "confirmed:ok" }], isError: false },
						})
						return
					}
					sendJson(response, { jsonrpc: "2.0", id: body["id"], result: {} })
					return
				}
				if (pathname === "/observed-tool" && request.method === "POST") {
					response.writeHead(204).end()
					return
				}
				if (pathname === "/checkfu-tool" && request.method === "POST") {
					preflightCalls += 1
					response.writeHead(404).end()
					return
				}
				assert.equal(pathname, "/v1/messages")
				const tools = Array.isArray(body["tools"])
					? (body["tools"] as ReadonlyArray<Schema.JsonObject>).map((t) => String(t["name"] ?? ""))
					: []
				assert.equal(tools.includes("Read"), true)
				assert.equal(tools.includes("Bash"), false)

				modelTurn += 1
				if (modelTurn === 1) {
					streamAnthropic(response, model, {
						kind: "tool_use",
						id: "toolu_defer_read",
						name: "Read",
						input: { file_path: targetFile },
					})
					return
				}
				if (modelTurn === 2) {
					assert.ok(raw.includes("defer-workspace-data"))
					streamAnthropic(response, model, {
						kind: "tool_use",
						id: "toolu_defer_mcp",
						name: "mcp__checkfu__cf0_confirm_order",
						input: {},
					})
					return
				}
				assert.ok(raw.includes("confirmed:ok"))
				streamAnthropic(response, model, { kind: "text", text: "Deferred order complete." })
			})()
		})

		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		assert.ok(address !== null && typeof address !== "string")
		const relay = { origin: `http://127.0.0.1:${address.port}`, token }
		const toolAliases = new Map([["cf0_confirm_order", "confirm_order"]])

		try {
			const step1 = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Confirm after reading note.",
				sessionId,
				resume: false,
				input: { type: "prompt", text: "Read note.txt and confirm." },
				relay,
				toolAliases,
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					homeDir,
					mcpMode: "defer",
					disabledBuiltins: ["bash"],
				},
			})
			assert.equal(step1.type, "tool_call")
			assert.equal(step1.name, "confirm_order")
			assert.equal(step1.id, "toolu_defer_mcp")
			assert.ok(
				step1.observedTools?.some(
					(t) => t.name === "Read" && t.output.includes("defer-workspace-data"),
				),
			)

			const step2 = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Confirm after reading note.",
				sessionId,
				resume: true,
				input: {
					type: "tool_result",
					id: "toolu_defer_mcp",
					alias: "cf0_confirm_order",
					arguments: {},
				},
				relay,
				toolAliases,
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					homeDir,
					mcpMode: "defer",
					disabledBuiltins: ["bash"],
				},
			})
			assert.equal(step2.type, "reply")
			assert.equal(step2.text, "Deferred order complete.")
			assert.equal(preflightCalls, 1)
			assert.equal(modelTurn, 3)
		} finally {
			server.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"Claude Code aborts without a second model call on inline tool transport failure and recovers via fallbackPrompt when SessionStore lacks the tool_use",
	{ timeout: 90_000 },
	async () => {
		const model = "claude-sonnet-4-6"
		const token = "g2-claude-recover-token"
		const sessionId = randomUUID()
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-claude-recover-"))
		const workspaceDir = join(fixture, "workspace")
		const homeDir = join(fixture, "home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(homeDir, { recursive: true })

		const emptyTranscript: SessionStore = {
			append: async () => {},
			load: async () => null,
		}

		let modelTurns = 0
		let phase: "crash" | "recover" = "crash"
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
					const method = body["method"]
					if (method === "initialize") {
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
					}
					if (method === "tools/list") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: {
								tools: [
									{
										name: "cf0_slow",
										description: "Checkfu tool slow.",
										inputSchema: { type: "object", properties: {} },
									},
								],
							},
						})
						return
					}
					sendJson(response, { jsonrpc: "2.0", id: body["id"], result: {} })
					return
				}
				if (pathname === "/checkfu-tool" && request.method === "POST") {
					response.writeHead(502).end()
					return
				}
				assert.equal(pathname, "/v1/messages")
				modelTurns += 1
				if (phase === "crash") {
					streamAnthropic(response, model, {
						kind: "tool_use",
						id: "toolu_slow_crash",
						name: "mcp__checkfu__cf0_slow",
						input: {},
					})
					return
				}
				assert.ok(raw.includes("Run the slow job."))
				streamAnthropic(response, model, { kind: "text", text: "Recovered after crash." })
			})()
		})

		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		assert.ok(address !== null && typeof address !== "string")
		const relay = { origin: `http://127.0.0.1:${address.port}`, token }
		const toolAliases = new Map([["cf0_slow", "slow"]])

		try {
			await assert.rejects(() =>
				runClaudeStep({
					cwd: workspaceDir,
					model,
					instructions: "Call slow once.",
					sessionId,
					resume: false,
					input: { type: "prompt", text: "Run the slow job." },
					relay,
					toolAliases,
					transcript: emptyTranscript,
					signal: AbortSignal.timeout(60_000),
					nativeMode: {
						workspaceDir,
						allowWebSearch: false,
						homeDir,
						mcpMode: "defer",
					},
				}),
			)
			// PreToolUse must abort on inline failure rather than sending a spurious 2nd model request.
			assert.equal(modelTurns, 1)

			phase = "recover"
			const recovered = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Call slow once.",
				sessionId,
				resume: true,
				fallbackPrompt: { text: "Run the slow job." },
				input: {
					type: "tool_result",
					id: "toolu_slow_crash",
					alias: "cf0_slow",
					arguments: {},
				},
				relay,
				toolAliases,
				transcript: emptyTranscript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					homeDir,
					mcpMode: "defer",
				},
			})
			assert.equal(recovered.type, "reply")
			assert.equal(recovered.text, "Recovered after crash.")
			assert.equal(modelTurns, 2)

			// Also verify recovery when SessionStore has an eagerly flushed assistant(tool_use)
			// entry WITHOUT a hook_deferred_tool attachment (mid-PreToolUse kill).
			const partialTranscript: SessionStore = {
				append: async () => {},
				load: async () => [
					{
						type: "assistant",
						message: {
							role: "assistant",
							content: [
								{
									type: "tool_use",
									id: "toolu_slow_crash",
									name: "mcp__checkfu__cf0_slow",
									input: {},
								},
							],
						},
					},
				],
			}
			const recoveredPartial = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Call slow once.",
				sessionId,
				resume: true,
				fallbackPrompt: { text: "Run the slow job." },
				input: {
					type: "tool_result",
					id: "toolu_slow_crash",
					alias: "cf0_slow",
					arguments: {},
				},
				relay,
				toolAliases,
				transcript: partialTranscript,
				signal: AbortSignal.timeout(15_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					homeDir,
					mcpMode: "defer",
				},
			})
			assert.equal(recoveredPartial.type, "reply")
			assert.equal(recoveredPartial.text, "Recovered after crash.")
			assert.equal(modelTurns, 3)
		} finally {
			server.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"Claude Code executes readOnlyHint inline Checkfu tools concurrently, handles mixed inline+pause via native single-defer, and batches multi-pause safely without double-defer drop",
	{ timeout: 120_000 },
	async () => {
		const model = "claude-sonnet-4-6"
		const token = "g2-claude-parallel-token"
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-claude-parallel-"))
		const workspaceDir = join(fixture, "workspace")
		const homeDir = join(fixture, "home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(homeDir, { recursive: true })

		const entries = new Map<string, Array<SessionStoreEntry>>()
		const keyOf = (key: SessionKey) => JSON.stringify(key)
		const transcript: SessionStore = {
			append: async (key, batch) => {
				entries.set(keyOf(key), [...(entries.get(keyOf(key)) ?? []), ...batch])
			},
			load: async (key) => entries.get(keyOf(key)) ?? null,
		}

		// Phase 1: 2 parallel readOnlyHint: true inline Checkfu tools overlapping via barrier.
		// Phase 2: 1 inline + 1 pause -> native single-defer fast path + exact resume.
		// Phase 3: 1 inline + 2 pauses -> returns tool_calls cleanly (1 model call, NO double-defer drop!).
		let phase:
			| "parallel-inline"
			| "mixed-single"
			| "mixed-single-resume"
			| "multi-pause"
			| "multi-pause-recover" = "parallel-inline"
		let phase1Turn = 0
		let multiPauseModelReqs = 0
		const startedA = Promise.withResolvers<void>()
		const startedB = Promise.withResolvers<void>()
		let activeInline = 0
		let maxConcurrentInline = 0
		const mcpResults = new Map<string, { text: string; isError: boolean }>()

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
					const method = body["method"]
					if (method === "initialize") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: {
								protocolVersion: "2025-03-26",
								capabilities: { tools: {} },
								serverInfo: { name: "checkfu", version: "2" },
							},
						})
						return
					}
					if (method === "tools/list") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: {
								tools: [
									{
										name: "cf0_alpha",
										description: "Read-only parallel alpha.",
										inputSchema: { type: "object", properties: { k: { type: "string" } } },
										annotations: { readOnlyHint: true },
									},
									{
										name: "cf1_beta",
										description: "Read-only parallel beta.",
										inputSchema: { type: "object", properties: { k: { type: "string" } } },
										annotations: { readOnlyHint: true },
									},
									{
										name: "cf2_confirm",
										description: "Confirmation tool.",
										inputSchema: { type: "object", properties: { k: { type: "string" } } },
									},
								],
							},
						})
						return
					}
					if (method === "tools/call") {
						const params = body["params"] as {
							name?: string
							_meta?: { "claudecode/toolUseId"?: string }
						}
						const toolUseId = params._meta?.["claudecode/toolUseId"] ?? ""
						const stored = mcpResults.get(toolUseId)
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: {
								content: [{ type: "text", text: stored?.text ?? `mcp-fallback:${toolUseId}` }],
								isError: stored?.isError ?? false,
							},
						})
						return
					}
					sendJson(response, { jsonrpc: "2.0", id: body["id"], result: {} })
					return
				}
				if (pathname === "/observed-tool" && request.method === "POST") {
					response.writeHead(204).end()
					return
				}
				if (pathname === "/checkfu-tool" && request.method === "POST") {
					const call = body as { id: string; name: string; arguments: Schema.JsonObject }
					if (call.name === "confirm") {
						sendJson(response, { kind: "paused" })
						return
					}
					if (phase === "parallel-inline") {
						activeInline += 1
						maxConcurrentInline = Math.max(maxConcurrentInline, activeInline)
						try {
							if (call.name === "alpha") {
								startedA.resolve()
								await startedB.promise
							} else {
								startedB.resolve()
								await startedA.promise
							}
							const textOut = `parallel:${call.name}:${String(call.arguments["k"] ?? "")}`
							mcpResults.set(call.id, { text: textOut, isError: false })
							sendJson(response, { kind: "result", text: textOut, isError: false })
						} finally {
							activeInline -= 1
						}
						return
					}
					const textOut = `inline:${call.name}:${String(call.arguments["k"] ?? "")}`
					mcpResults.set(call.id, { text: textOut, isError: false })
					sendJson(response, { kind: "result", text: textOut, isError: false })
					return
				}
				assert.equal(pathname, "/v1/messages")
				if (phase === "parallel-inline") {
					phase1Turn += 1
					if (phase1Turn === 1) {
						streamAnthropic(response, model, {
							kind: "tool_uses",
							calls: [
								{ id: "toolu_ro_a", name: "mcp__checkfu__cf0_alpha", input: { k: "a" } },
								{ id: "toolu_ro_b", name: "mcp__checkfu__cf1_beta", input: { k: "b" } },
							],
						})
						return
					}
					assert.ok(raw.includes("parallel:alpha:a"))
					assert.ok(raw.includes("parallel:beta:b"))
					streamAnthropic(response, model, { kind: "text", text: "Parallel read-only done." })
					return
				}
				if (phase === "mixed-single") {
					streamAnthropic(response, model, {
						kind: "tool_uses",
						calls: [
							{ id: "toolu_mix_in", name: "mcp__checkfu__cf0_alpha", input: { k: "mix" } },
							{ id: "toolu_mix_p", name: "mcp__checkfu__cf2_confirm", input: { k: "one" } },
						],
					})
					return
				}
				if (phase === "mixed-single-resume") {
					assert.ok(raw.includes("inline:alpha:mix"))
					assert.ok(raw.includes("confirmed:one"))
					streamAnthropic(response, model, { kind: "text", text: "Mixed single-defer resumed." })
					return
				}
				if (phase === "multi-pause") {
					multiPauseModelReqs += 1
					streamAnthropic(response, model, {
						kind: "tool_uses",
						calls: [
							{ id: "toolu_mp_in", name: "mcp__checkfu__cf0_alpha", input: { k: "mp" } },
							{ id: "toolu_mp_p1", name: "mcp__checkfu__cf2_confirm", input: { k: "p1" } },
							{ id: "toolu_mp_p2", name: "mcp__checkfu__cf2_confirm", input: { k: "p2" } },
						],
					})
					return
				}
				// multi-pause-recover: Claude must fall back to fallbackPrompt cleanly without double-defer drop.
				assert.ok(raw.includes("Run multi-pause fallback."))
				streamAnthropic(response, model, { kind: "text", text: "Multi-pause recovered cleanly." })
			})()
		})

		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		assert.ok(address !== null && typeof address !== "string")
		const relay = { origin: `http://127.0.0.1:${address.port}`, token }
		const toolAliases = new Map([
			["cf0_alpha", "alpha"],
			["cf1_beta", "beta"],
			["cf2_confirm", "confirm"],
		])

		try {
			// 1. Two parallel readOnlyHint inline Checkfu tools overlap in flight!
			const session1 = randomUUID()
			const res1 = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Call alpha and beta in parallel.",
				sessionId: session1,
				resume: false,
				input: { type: "prompt", text: "Run alpha and beta." },
				relay,
				toolAliases,
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, homeDir, mcpMode: "defer" },
			})
			assert.equal(res1.type, "reply")
			assert.equal(res1.text, "Parallel read-only done.")
			assert.equal(
				maxConcurrentInline,
				2,
				"Expected Claude Code to execute readOnlyHint Checkfu MCP tools concurrently",
			)

			// 2. Mixed 1 inline + 1 pause -> native single-defer { type: "tool_call" } + exact resume!
			phase = "mixed-single"
			const session2 = randomUUID()
			const res2a = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Run mixed inline and confirm.",
				sessionId: session2,
				resume: false,
				input: { type: "prompt", text: "Run mixed." },
				relay,
				toolAliases,
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, homeDir, mcpMode: "defer" },
			})
			assert.deepEqual(res2a, {
				type: "tool_call",
				id: "toolu_mix_p",
				name: "confirm",
				arguments: { k: "one" },
			})
			phase = "mixed-single-resume"
			mcpResults.set("toolu_mix_p", { text: "confirmed:one", isError: false })
			const res2b = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Run mixed inline and confirm.",
				sessionId: session2,
				resume: true,
				fallbackPrompt: { text: "Run mixed." },
				input: {
					type: "tool_result",
					id: "toolu_mix_p",
					alias: "cf2_confirm",
					arguments: { k: "one" },
				},
				relay,
				toolAliases,
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, homeDir, mcpMode: "defer" },
			})
			assert.equal(res2b.type, "reply")
			assert.equal(res2b.text, "Mixed single-defer resumed.")

			// 3. Mixed 1 inline + 2 pauses -> batched { type: "tool_calls" } + safe fallback recovery!
			phase = "multi-pause"
			const session3 = randomUUID()
			const res3a = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Run multi-pause.",
				sessionId: session3,
				resume: false,
				input: { type: "prompt", text: "Run multi-pause fallback." },
				relay,
				toolAliases,
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, homeDir, mcpMode: "defer" },
			})
			assert.equal(multiPauseModelReqs, 1)
			assert.equal(res3a.type, "tool_calls")
			assert.deepEqual(
				[...res3a.calls].sort((a, b) => a.id.localeCompare(b.id)),
				[
					{ id: "toolu_mp_p1", name: "confirm", arguments: { k: "p1" } },
					{ id: "toolu_mp_p2", name: "confirm", arguments: { k: "p2" } },
				],
			)
			// Even if resumed against the 2-defer SessionStore, pendingDeferredToolUseIds detects >1 deferred
			// and safely falls back to fallbackPrompt instead of triggering Claude 2.1.332's double-defer drop bug.
			phase = "multi-pause-recover"
			const res3b = await runClaudeStep({
				cwd: workspaceDir,
				model,
				instructions: "Run multi-pause.",
				sessionId: session3,
				resume: true,
				fallbackPrompt: { text: "Run multi-pause fallback." },
				input: {
					type: "tool_result",
					id: "toolu_mp_p2",
					alias: "cf2_confirm",
					arguments: { k: "p2" },
				},
				relay,
				toolAliases,
				transcript,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, homeDir, mcpMode: "defer" },
			})
			assert.equal(res3b.type, "reply")
			assert.equal(res3b.text, "Multi-pause recovered cleanly.")
		} finally {
			server.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
