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
import { runGrokStep } from "../src/Grok.ts"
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
		const receipt = "CHECKFU_COMMITTED_RECEIPT"
		const calls: Array<string> = []
		const ambientRequests: Array<string> = []
		const gateway = createServer((request, response) => {
			void (async () => {
				if (request.url === "/unadmitted") ambientRequests.push(request.url)
				assert.equal(request.url, "/v1/chat/completions")
				assert.equal(request.headers.authorization, `Bearer ${token}`)
				const body = await text(request)
				assertNoAmbientDiscovery(body)
				calls.push(body)
				const retained = body.includes(receipt)
				const title = body.includes('"name":"session_title"')
				const delta =
					title || retained
						? { role: "assistant", content: title ? "Receipt lookup" : receipt }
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
							frame({}, title || retained ? "stop" : "tool_calls") +
							"data: [DONE]\n\n",
					)
			})().catch(() => response.writeHead(500).end())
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
				input: "Look up order 42.",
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
			const firstStepCalls = calls.length
			assert.ok(calls.some((body) => body.includes('"name":"CallMcpTool"')))
			const second = await runGrokStep(
				{ ...step, results: [{ ...first, text: receipt, isError: false }] },
				AbortSignal.timeout(50_000),
			)
			assert.deepEqual(second, { type: "reply", text: receipt })
			assert.ok(calls.slice(firstStepCalls).some((body) => body.includes(receipt)))
			assert.deepEqual(ambientRequests, [])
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
