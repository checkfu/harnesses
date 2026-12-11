import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import type * as Schema from "effect/Schema"
import { GROK_NATIVE_TOOL_NAMES } from "../../src/Protocol/NativeToolAllowlists.ts"
import { runGrokStep } from "../src/Grok.ts"
import { decodeChatRequest } from "./ManagedHostNote.ts"

const executable = process.env["CHECKFU_GROK_BUILD_BIN"]

await it(
	"Grok Build G2 runs with native workspace tools, disables web search when limited, and persists ACP session across turns",
	{
		skip: executable === undefined,
		timeout: 150_000,
	},
	async () => {
		assert.ok(executable)
		const model = "fixture/grok"
		const token = "grok-g2-token"
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-grok-g2-"))
		const workspaceDir = join(fixture, "workspace")
		const homeDir = join(fixture, "grok-home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(homeDir, { recursive: true })
		await writeFile(join(workspaceDir, "note.txt"), "grok-g2-workspace-ok\n", "utf8")

		let taskRequests = 0
		const advertisedTools: Array<ReadonlyArray<string>> = []
		const failures: Array<unknown> = []

		const gateway = createServer((request, response) => {
			void (async () => {
				if (request.method === "GET" && request.url === "/v1/models") {
					response.writeHead(405).end()
					return
				}
				if (request.method === "POST" && request.url === "/observed-tool") {
					response.writeHead(204).end()
					return
				}
				assert.equal(request.method, "POST")
				assert.equal(request.url, "/v1/chat/completions")
				assert.equal(request.headers.authorization, `Bearer ${token}`)
				const raw = await text(request)
				const body = decodeChatRequest(raw)
				const toolNames = body.tools.flatMap(({ type, function: tool }) =>
					type === "function" && tool !== undefined ? [tool.name] : [],
				)
				const isTitle = body.tools.length === 1 && toolNames[0] === "session_title"
				if (!isTitle) {
					taskRequests += 1
					advertisedTools.push(toolNames)
					assert.ok(toolNames.length > 0, "Grok G2 must expose native workspace tools")
					assert.equal(
						toolNames.some((n) => n.toLowerCase().includes("websearch") || n === "web_search"),
						false,
						`Web search must be disabled when allowWebSearch is false: ${toolNames.join(",")}`,
					)
					const unlisted = toolNames.filter((name) => !GROK_NATIVE_TOOL_NAMES.has(name))
					assert.deepEqual(
						unlisted,
						[],
						`Every built-in Grok tool must be admitted by GROK_NATIVE_TOOL_NAMES: ${unlisted.join(",")}`,
					)
				}
				const replyText = isTitle
					? "Grok G2 Task"
					: taskRequests === 1
						? "grok-g2-turn-1"
						: "grok-g2-turn-2"
				const frame = (delta: Schema.JsonObject, finish_reason: string | null) =>
					`data: ${JSON.stringify({
						id: "grok_g2_fixture",
						object: "chat.completion.chunk",
						created: 42,
						model,
						choices: [{ index: 0, delta, finish_reason }],
					})}\n\n`
				response
					.writeHead(200, { "content-type": "text/event-stream" })
					.end(
						frame({ role: "assistant", content: replyText }, null) +
							frame({}, "stop") +
							"data: [DONE]\n\n",
					)
			})().catch((error: unknown) => {
				failures.push(error)
				response.writeHead(500).end()
			})
		})
		gateway.listen(0, "127.0.0.1")
		await once(gateway, "listening")
		try {
			const address = gateway.address()
			assert.ok(address !== null && typeof address !== "string")
			const origin = `http://127.0.0.1:${address.port}`
			const relay = { baseUrl: new URL("/v1", origin), token }

			const turn1 = await runGrokStep(
				{
					executable,
					model,
					relay,
					instructions: "Follow workspace rules.",
					input: "Inspect the workspace.",
					history: [],
					tools: [],
					results: [],
					nativeMode: {
						workspaceDir,
						allowWebSearch: false,
						homeDir,
					},
				},
				AbortSignal.timeout(65_000),
			)
			assert.equal(turn1.type, "reply")
			assert.equal(turn1.text, "grok-g2-turn-1")
			assert.ok(turn1.grokSessionId !== undefined && turn1.grokSessionId.length > 0)

			const turn2 = await runGrokStep(
				{
					executable,
					model,
					relay,
					instructions: "Follow workspace rules.",
					input: "Continue.",
					history: [],
					tools: [],
					results: [],
					nativeMode: {
						workspaceDir,
						allowWebSearch: false,
						homeDir,
						sessionId: turn1.grokSessionId,
					},
				},
				AbortSignal.timeout(65_000),
			)
			assert.equal(turn2.type, "reply")
			assert.equal(turn2.text, "grok-g2-turn-2")
			assert.ok(turn2.grokSessionId !== undefined && turn2.grokSessionId.length > 0)
			assert.equal(taskRequests, 2)
			assert.deepEqual(failures, [])
			process.stdout.write(`grok-g2-advertised-tools: ${advertisedTools[0]?.join(",")}\n`)
		} finally {
			gateway.closeAllConnections()
			await new Promise<void>((resolve) => {
				gateway.close(() => resolve())
			})
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
