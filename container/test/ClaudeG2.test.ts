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
		  },
) => {
	const usage = { input_tokens: 20, output_tokens: 10 }
	const emit = (type: string, body: Schema.JsonObject = {}) => {
		response.write(`event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, body))}\n\n`)
	}
	response.writeHead(200, { "content-type": "text/event-stream" })
	emit("message_start", {
		message: {
			id: action.kind === "text" ? "msg_g2_final" : `msg_${action.id}`,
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
					} as unknown as SessionStoreEntry,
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
