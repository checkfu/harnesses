import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import type * as Schema from "effect/Schema"
import { hostNoteReply, hostNoteResult } from "../../test/standalone/conformance/host-tool-result.ts"
import { runGrokStep } from "../src/Grok.ts"
import { assertManagedPrompt, decodeChatRequest, managedHostNote, managedVisionInput } from "./ManagedHostNote.ts"
import { assertNoAmbientDiscovery, plantAmbientDiscovery, useAmbientDiscovery } from "./NativeDiscovery.ts"

const executable = process.env["CHECKFU_GROK_BUILD_BIN"]

await it(
	"parks a Grok Build MCP call and starts a fresh process with the committed result",
	{
		skip: executable === undefined,
		timeout: 120_000,
	},
	async () => {
		assert.ok(executable)
		assert.match(execFileSync(executable, ["--version"], { encoding: "utf8" }), /^grok 2\./u)
		const model = "fixture/grok"
		const token = "private-checkfu-relay-token"
		const receipt = hostNoteResult("42")
		const task = "Look up order 42."
		const failures: unknown[] = []
		let taskRequests = 0
		let titleRequests = 0
		let committed: ReturnType<typeof managedHostNote> | undefined
		const ambientRequests: Array<string> = []
		const gateway = createServer((request, response) => {
			void (async () => {
				if (request.url === "/unadmitted") ambientRequests.push(request.url)
				// Match the native relay's refusal of model discovery. Only completions enter the scenario.
				if (request.method === "GET" && request.url === "/v1/models") {
					response.writeHead(request.headers.authorization === `Bearer ${token}` ? 405 : 404).end()
					return
				}
				assert.equal(request.method, "POST")
				assert.equal(request.url, "/v1/chat/completions")
				assert.equal(request.headers.authorization, `Bearer ${token}`)
				const raw = await text(request)
				assertNoAmbientDiscovery(raw)
				const body = decodeChatRequest(raw)
				const toolNames = body.tools.flatMap(({ type, function: tool }) =>
					type === "function" && tool !== undefined ? [tool.name] : [],
				)
				const title = body.tools.length === 1 && toolNames[0] === "session_title"
				const completing = committed !== undefined
				assertManagedPrompt(body, "user_query", task, committed === undefined ? [] : [committed], !title)
				if (title) {
					assert.equal(++titleRequests, completing ? 2 : 1)
				} else {
					assert.equal(++taskRequests, completing ? 2 : 1)
					assert.ok(toolNames.includes("CallMcpTool"))
				}
				const delta =
					title || completing
						? { role: "assistant", content: title ? "Receipt lookup" : hostNoteReply }
						: {
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: "fixture-tool",
										type: "function",
										function: {
											name: "CallMcpTool",
											arguments: JSON.stringify({
												server: "checkfu",
												toolName: "request_receipt",
												arguments: { order: "42" },
											}),
										},
									},
								],
							}
				const frame = (delta: Schema.JsonObject, finish_reason: string | null) =>
					`data: ${JSON.stringify({
						id: "fixture",
						object: "chat.completion.chunk",
						created: 42,
						model,
						choices: [{ index: 0, delta, finish_reason }],
					})}\n\n`
				response
					.writeHead(200, { "content-type": "text/event-stream" })
					.end(
						frame(delta, null) +
							frame({}, title || completing ? "stop" : "tool_calls") +
							"data: [DONE]\n\n",
					)
			})().catch((error: unknown) => {
				failures.push(error)
				response.writeHead(500).end()
			})
		})
		gateway.listen(0, "127.0.0.1")
		await once(gateway, "listening")
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-grok-test-"))
		let restore = () => {}
		try {
			const address = gateway.address()
			assert.ok(address !== null && typeof address !== "string")
			const origin = `http://127.0.0.1:${address.port}`
			const home = join(fixture, "home")
			const cwd = join(fixture, "workspace")
			await plantAmbientDiscovery(home, cwd, `${origin}/unadmitted`)
			restore = useAmbientDiscovery(home, cwd)
			const step = {
				executable,
				model,
				relay: { baseUrl: new URL("/v1", origin), token },
				instructions: "Use Checkfu tools for the requested lookup.",
				input: task,
				images: [managedVisionInput],
				history: [],
				tools: [
					{
						name: "request_receipt",
						description: "Get the receipt for an order.",
						parameters: {
							type: "object",
							properties: { order: { type: "string" } },
							required: ["order"],
						},
					},
				],
				results: [],
			}
			const first = await runGrokStep(step, AbortSignal.timeout(50_000))
			assert.equal(first.type, "tool_call")
			assert.equal(first.name, "request_receipt")
			assert.deepEqual(first.arguments, { order: "42" })
			assert.equal(taskRequests, 1)
			assert.equal(titleRequests, 1)
			committed = managedHostNote(first, "42")
			const second = await runGrokStep(
				{ ...step, results: [{ ...first, text: receipt, isError: false }] },
				AbortSignal.timeout(50_000),
			)
			assert.deepEqual(second, { type: "reply", text: hostNoteReply })
			assert.equal(taskRequests, 2)
			assert.equal(titleRequests, 2)
			assert.deepEqual(ambientRequests, [])
			assert.deepEqual(failures, [])
		} catch (error) {
			if (failures.length === 0) throw error
			throw new AggregateError(failures, "Grok Build did not follow the host tool scenario.", { cause: error })
		} finally {
			restore()
			gateway.closeAllConnections()
			await new Promise<void>((resolve) => {
				gateway.close(() => resolve())
			})
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
