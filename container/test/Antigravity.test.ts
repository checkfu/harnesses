import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import * as Schema from "effect/Schema"
import {
	hostNoteReply,
	hostNoteResult,
} from "../../test/standalone/conformance/host-tool-result.ts"
import { runAntigravityStep } from "../src/Antigravity.ts"
import {
	assertManagedPrompt,
	decodeChatRequest,
	managedHostNote,
	managedVisionInput,
} from "./ManagedHostNote.ts"
import { antigravityFunctionPrefix } from "../../src/Protocol/Native.ts"

const readChild = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ port: Schema.Int, pid: Schema.Int })),
)
const descendant = `
	const http = require('node:http');
	process.on('SIGTERM', () => {});
	const socket = http.createServer((_request, response) => response.end('still running'));
	socket.listen(0, '127.0.0.1', () => process.send(socket.address().port));
`

const stopFixture = async (file: string) => {
	try {
		const { pid } = readChild(await readFile(file, "utf8"))
		process.kill(pid, "SIGKILL")
	} catch (error) {
		if (
			!(
				error instanceof Error &&
				"code" in error &&
				(error.code === "ENOENT" || error.code === "ESRCH")
			)
		) {
			throw error
		}
	}
}

for (const stdout of ["ignore", "inherit"] as const) {
	await it(
		`stops a surviving Python SDK descendant with ${stdout} stdout`,
		{ timeout: 30_000 },
		async () => {
			const scratch = await mkdtemp(join(tmpdir(), "checkfu-antigravity-process-test-"))
			const executable = join(scratch, "python-fixture")
			const childInfo = join(scratch, "child.json")
			try {
				await writeFile(
					executable,
					`#!${process.execPath}\n` +
						`
			const { spawn } = require('node:child_process');
			const { writeFileSync } = require('node:fs');
			const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {
				stdio: ['ignore', '${stdout}', 'ignore', 'ipc']
			});
			child.on('message', (port) => {
				writeFileSync(${JSON.stringify(childInfo)}, JSON.stringify({ port, pid: child.pid }));
				process.stdout.write(JSON.stringify({ text: 'SDK reply' }), () => process.exit(0));
			});
			process.stdin.resume();
		`,
					{ mode: 0o700 },
				)
				const outcome = await runAntigravityStep(
					{
						python: executable,
						model: "fixture",
						modelUrl: new URL("http://127.0.0.1:1"),
						instructions: "",
						input: "Run the fixture.",
						history: [],
						tools: [],
						results: [],
					},
					AbortSignal.timeout(20_000),
				)
				assert.deepEqual(outcome, { type: "reply", text: "SDK reply" })
				const { port } = readChild(await readFile(childInfo, "utf8"))
				await assert.rejects(
					fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(2000) }),
					TypeError,
				)
			} finally {
				try {
					await stopFixture(childInfo)
				} finally {
					await rm(scratch, { recursive: true, force: true })
				}
			}
		},
	)
}

const python = process.env["CHECKFU_ANTIGRAVITY_PYTHON"]
if (python !== undefined) {
	await it(
		"refuses oversized arguments and continues with a committed OpenAPI tool result",
		{ timeout: 75_000 },
		async () => {
			const name = "mcp__orders__lookup"
			const args = { path: { id: "order-42" } }
			const receipt = hostNoteResult("42")
			const task = "Look up order 42."
			const failures: Array<unknown> = []
			let requests = 0
			let committed: ReturnType<typeof managedHostNote> | undefined
			const provider = createServer((request, response) => {
				void (async () => {
					assert.equal(request.method, "POST")
					assert.equal(request.url, "/v1/chat/completions")
					const body = decodeChatRequest(await text(request))
					const completing = committed !== undefined
					const oversized = ++requests === 1
					if (!oversized && !completing) {
						const refusal = body.messages.findLast(({ role }) => role === "tool")
						assert.ok(refusal)
						assert.match(JSON.stringify(refusal.content), /over 16384 characters/u)
					}
					assert.ok(requests <= 3)
					assertManagedPrompt(
						body,
						"USER_REQUEST",
						task,
						committed === undefined ? [] : [committed],
						true,
					)
					const toolCalls = [
						{
							index: 0,
							id: oversized ? "call_oversized_lookup" : "call_lookup",
							type: "function",
							function: {
								name: antigravityFunctionPrefix + name,
								arguments: JSON.stringify(oversized ? { path: { id: "x".repeat(17_000) } } : args),
							},
						},
					]
					const chunk = (delta: Schema.JsonObject, finish_reason: string | null) =>
						`data: ${JSON.stringify({
							id: "chatcmpl_fixture",
							object: "chat.completion.chunk",
							model: "fixture",
							created: 0,
							choices: [{ index: 0, delta, finish_reason }],
						})}\n\n`
					response
						.writeHead(200, { "content-type": "text/event-stream" })
						.end(
							chunk({ role: "assistant" }, null) +
								(completing
									? chunk({ content: hostNoteReply }, null)
									: chunk({ tool_calls: toolCalls }, null)) +
								chunk({}, completing ? "stop" : "tool_calls") +
								"data: [DONE]\n\n",
						)
				})().catch((error: unknown) => {
					failures.push(error)
					response.writeHead(500).end()
				})
			})
			provider.listen(0, "127.0.0.1")
			await once(provider, "listening")
			try {
				const address = provider.address()
				assert.ok(address !== null && typeof address !== "string")
				const scalar = { type: ["string", "number", "boolean"] }
				const parameters = {
					type: "object",
					required: ["path"],
					additionalProperties: false,
					properties: {
						path: {
							type: "object",
							required: ["id"],
							additionalProperties: false,
							properties: {
								id: {
									type: "string",
									allOf: [{ anyOf: [scalar, { type: "array", items: scalar }] }],
								},
							},
						},
					},
				}
				const request = {
					python,
					model: "fixture",
					modelUrl: new URL(`http://127.0.0.1:${address.port}/v1`),
					instructions: "Use the toolbox to look up the order.",
					input: task,
					images: [managedVisionInput],
					history: [],
					tools: [{ name, description: "Look up an order.", parameters }],
				}
				const call = await runAntigravityStep(
					{ ...request, results: [] },
					AbortSignal.timeout(30_000),
				)
				assert.equal(call.type, "tool_call")
				assert.equal(call.name, name)
				assert.deepEqual(call.arguments, args)
				assert.equal(requests, 2)
				committed = managedHostNote(call, "42")
				const reply = await runAntigravityStep(
					{ ...request, results: [{ ...call, text: receipt, isError: false }] },
					AbortSignal.timeout(30_000),
				)
				assert.deepEqual(reply, { type: "reply", text: hostNoteReply })
				assert.equal(requests, 3)
				assert.deepEqual(failures, [])
			} catch (error) {
				if (failures.length === 0) {
					throw error
				}
				throw new AggregateError(failures, "Antigravity did not follow the host tool scenario.", {
					cause: error,
				})
			} finally {
				await new Promise<void>((resolve, reject) => {
					provider.close((error) => (error === undefined ? resolve() : reject(error)))
					provider.closeAllConnections()
				})
			}
		},
	)
}
