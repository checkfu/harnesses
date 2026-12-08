import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import {
	hostNoteReply,
	hostNoteResult,
} from "../../test/standalone/conformance/host-tool-result.ts"
import { runClaudeStep } from "../src/Claude.ts"
import {
	assertNoAmbientDiscovery,
	plantAmbientDiscovery,
	useAmbientDiscovery,
} from "./NativeDiscovery.ts"

const model = "claude-sonnet-4-6"
const token = "test-model-route-token"
const alias = "receipt"
const nativeTool = `mcp__checkfu__${alias}`
const lookups = ["42", "43", "44"].map((order) => ({
	id: `toolu_receipt_${order}`,
	arguments: { order },
	receipt: hostNoteResult(order),
}))
const oversizedLookup = {
	id: "toolu_oversized_receipt",
	arguments: { order: "x".repeat(17_000) },
	receipt: "",
}
const reply = hostNoteReply
const image = {
	media_type: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMKIQlcg0gBg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAcei748l92fnvEAAAAASUVORK5CYII=",
} as const
const fixtureMessages = Schema.decodeUnknownSync(
	Schema.Array(
		Schema.Struct({
			role: Schema.String,
			content: Schema.Array(Schema.JsonObject),
		}),
	),
)
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

const sendJson = (response: ServerResponse, value: unknown) => {
	response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value))
}

const mcpAnswer = (body: Schema.JsonObject) => {
	switch (body["method"]) {
		case "ping":
			return {}
		case "initialize":
			return {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "checkfu", version: "1" },
			}
		case "tools/list":
			return {
				tools: [
					{
						name: alias,
						description: "Ask the owner for the specified order receipt.",
						inputSchema: {
							type: "object",
							properties: { order: { type: "string" } },
							required: ["order"],
						},
					},
				],
			}
		default:
			throw new Error(`Unexpected MCP request ${JSON.stringify(body["method"])} from Claude.`)
	}
}

const streamClaude = (response: ServerResponse, next: (typeof lookups)[number] | undefined) => {
	const usage = { input_tokens: 18, output_tokens: 4 }
	const event = (type: string, body: Schema.JsonObject = {}) => {
		response.write(`event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, body))}\n\n`)
	}
	response.writeHead(200, { "content-type": "text/event-stream" })
	event("message_start", {
		message: {
			id: next === undefined ? "msg_final_receipt" : `msg_${next.id}`,
			type: "message",
			model,
			role: "assistant",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage,
		},
	})
	event("content_block_start", {
		index: 0,
		content_block:
			next === undefined
				? { type: "text", text: "" }
				: { type: "tool_use", id: next.id, name: nativeTool, input: {} },
	})
	event("content_block_delta", {
		index: 0,
		delta:
			next === undefined
				? { type: "text_delta", text: reply }
				: { type: "input_json_delta", partial_json: JSON.stringify(next.arguments) },
	})
	event("content_block_stop", { index: 0 })
	event("message_delta", {
		delta: { stop_reason: next === undefined ? "end_turn" : "tool_use", stop_sequence: null },
		usage,
	})
	event("message_stop")
	response.end()
}

for (const mode of ["text", "text and image", "image only"] as const) {
	await it(
		`resumes Claude tool calls with exact receipts and the original input (${mode})`,
		{ timeout: 75_000 },
		async () => {
			const fixture = await mkdtemp(join(tmpdir(), "checkfu-claude-test-"))
			const cwd = join(fixture, "workspace")
			const sessionId = randomUUID()
			const entries = new Map<string, Array<SessionStoreEntry>>()
			const keyOf = (key: SessionKey) => JSON.stringify(key)
			const transcript: SessionStore = {
				append: async (key, batch) => {
					entries.set(keyOf(key), [...(entries.get(keyOf(key)) ?? []), ...batch])
				},
				load: async (key) => entries.get(keyOf(key)) ?? null,
			}
			const decodeObject = Schema.decodeUnknownSync(Schema.JsonObject)
			const providerRequests: Array<string> = []
			const failures: Array<unknown> = []
			const replayed: Array<string> = []
			let admitted: (typeof lookups)[number] | undefined
			const refusesOversized = mode === "text"
			const server = createServer((request, response) => {
				void (async () => {
					assert.equal(request.headers.authorization, `Bearer ${token}`)
					const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname
					if (path === "/mcp" && request.method === "GET") {
						response.writeHead(405).end()
						return
					}
					const raw = await text(request)
					const body = decodeJson(raw)
					if (path === "/mcp") {
						if (body["id"] === undefined) {
							response.writeHead(202).end()
							return
						}
						if (body["method"] === "tools/call") {
							assert.ok(admitted !== undefined, "Claude called a tool without a Checkfu result.")
							const params = decodeObject(body["params"])
							assert.equal(params["name"], alias)
							assert.deepEqual(params["arguments"], admitted.arguments)
							assert.equal(decodeObject(params["_meta"])["claudecode/toolUseId"], admitted.id)
							replayed.push(admitted.id)
							sendJson(response, {
								jsonrpc: "2.0",
								id: body["id"],
								result: { content: [{ type: "text", text: admitted.receipt }], isError: false },
							})
							return
						}
						if (body["method"] === "server/discover") {
							sendJson(response, {
								jsonrpc: "2.0",
								id: body["id"],
								error: { code: -32_601, message: "Method not found" },
							})
							return
						}
						sendJson(response, { jsonrpc: "2.0", id: body["id"], result: mcpAnswer(body) })
						return
					}
					assert.equal(path, "/v1/messages")
					assertNoAmbientDiscovery(body)
					assert.equal(body["model"], model)
					assert.equal((body["output_config"] as { effort?: string } | undefined)?.effort, "low")
					assert.ok(raw.includes(nativeTool))
					const messages = fixtureMessages(body["messages"])
					const attachments = messages
						.filter(({ role }) => role === "user")
						.flatMap(({ content }) => content.filter(({ type }) => type === "image"))
					assert.deepEqual(
						attachments,
						mode === "text" ? [] : [{ type: "image", source: { type: "base64", ...image } }],
					)
					const requestIndex = providerRequests.length
					providerRequests.push(raw)
					if (refusesOversized && requestIndex === 0) {
						streamClaude(response, oversizedLookup)
						return
					}
					const step = requestIndex - Number(refusesOversized)
					if (refusesOversized && step === 0) {
						const refusal = messages
							.flatMap(({ content }) => content)
							.find(
								(part) =>
									part["type"] === "tool_result" && part["tool_use_id"] === oversizedLookup.id,
							)
						assert.ok(refusal)
						assert.equal(refusal?.["is_error"], true)
						assert.match(JSON.stringify(refusal), /over 16384 characters/u)
					}
					assert.equal(replayed.length, step)
					for (const lookup of lookups.slice(0, step)) {
						assert.ok(raw.includes(`"tool_use_id":"${lookup.id}"`))
						assert.ok(raw.includes(lookup.receipt))
					}
					streamClaude(response, lookups[step])
				})().catch((error: unknown) => {
					failures.push(error)
					response.writeHead(400).end()
				})
			})
			server.listen(0, "127.0.0.1")
			await once(server, "listening")
			let restore = () => {}
			try {
				const address = server.address()
				assert.ok(address !== null && typeof address !== "string")
				const origin = `http://127.0.0.1:${address.port}`
				const home = join(fixture, "home")
				await plantAmbientDiscovery(home, cwd, `${origin}/unadmitted`)
				restore = useAmbientDiscovery(home, cwd)
				const request = {
					cwd,
					model,
					effort: "low" as const,
					instructions: "Use the admitted Checkfu receipt tool.",
					sessionId,
					relay: { origin, token },
					toolAliases: new Map([[alias, "lookup_order"]]),
					transcript,
					signal: AbortSignal.timeout(60_000),
				}
				let outcome = await runClaudeStep({
					...request,
					resume: false,
					input: {
						type: "prompt",
						text: mode === "image only" ? "" : "Find the receipts for orders 42, 43, and 44.",
						...(mode === "text" ? {} : { images: [image] }),
					},
				})
				assert.deepEqual(replayed, [])
				assert.ok(entries.size > 0)
				for (const lookup of lookups) {
					assert.equal(outcome.type === "tool_call" ? outcome.id : undefined, lookup.id)
					assert.deepEqual(outcome, {
						type: "tool_call",
						id: lookup.id,
						name: "lookup_order",
						arguments: lookup.arguments,
					})
					admitted = lookup
					outcome = await runClaudeStep({
						...request,
						resume: true,
						input: { type: "tool_result", id: lookup.id, alias, arguments: lookup.arguments },
					})
				}
				assert.deepEqual(outcome, { type: "reply", text: reply })
				assert.deepEqual(
					replayed,
					lookups.map(({ id }) => id),
				)
				assert.deepEqual(failures, [])
				assert.equal(providerRequests.length, lookups.length + 1 + Number(refusesOversized))
			} catch (error) {
				throw new AggregateError(
					[error, ...failures],
					`Claude issued ${providerRequests.length} provider requests.`,
					{ cause: error },
				)
			} finally {
				restore()
				server.closeAllConnections()
				await new Promise<void>((resolve) => {
					server.close(() => resolve())
				})
				await rm(fixture, { recursive: true, force: true })
			}
		},
	)
}
