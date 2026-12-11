import assert from "node:assert/strict"
import type * as Schema from "effect/Schema"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import { ANTIGRAVITY_NATIVE_TOOL_NAMES } from "../../src/Protocol/NativeToolAllowlists.ts"
import { runAntigravityStep } from "../src/Antigravity.ts"
import { decodeChatRequest } from "./ManagedHostNote.ts"

const python = process.env["CHECKFU_ANTIGRAVITY_PYTHON"]

await it(
	"Antigravity G2 exposes native workspace tools, gates search_web when limited, sets explicit save_dir, and persists conversation across turns",
	{
		skip: python === undefined,
		timeout: 120_000,
	},
	async () => {
		assert.ok(python)
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-antigravity-g2-"))
		const workspaceDir = join(fixture, "workspace")
		const stateDir = join(fixture, "state")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(stateDir, { recursive: true })
		await writeFile(join(workspaceDir, "note.txt"), "antigravity-g2-ok\n", "utf8")

		let requests = 0
		const advertisedTools: Array<ReadonlyArray<string>> = []
		const failures: Array<unknown> = []

		const provider = createServer((request, response) => {
			void (async () => {
				assert.equal(request.method, "POST")
				assert.equal(request.url, "/v1/chat/completions")
				const body = decodeChatRequest(await text(request))
				requests += 1
				const toolNames = body.tools.flatMap(({ type, function: tool }) =>
					type === "function" && tool !== undefined ? [tool.name] : [],
				)
				advertisedTools.push(toolNames)
				assert.ok(toolNames.length > 0, "Antigravity G2 must expose native workspace tools")
				assert.equal(
					toolNames.includes("search_web") || toolNames.includes("web_search"),
					false,
					`Web search must be disabled when allowWebSearch is false: ${toolNames.join(",")}`,
				)
				const unlisted = toolNames.filter((name) => !ANTIGRAVITY_NATIVE_TOOL_NAMES.has(name))
				assert.deepEqual(
					unlisted,
					[],
					`Every built-in Antigravity tool must be admitted by ANTIGRAVITY_NATIVE_TOOL_NAMES: ${unlisted.join(",")}`,
				)
				const replyText = requests === 1 ? "antigravity-g2-turn-1" : "antigravity-g2-turn-2"
				const chunk = (delta: Schema.JsonObject, finish_reason: string | null) =>
					`data: ${JSON.stringify({
						id: "chatcmpl_ag_g2",
						object: "chat.completion.chunk",
						model: "fixture",
						created: 0,
						choices: [{ index: 0, delta, finish_reason }],
					})}\n\n`
				response
					.writeHead(200, { "content-type": "text/event-stream" })
					.end(
						chunk({ role: "assistant" }, null) +
							chunk({ content: replyText }, null) +
							chunk({}, "stop") +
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
			const modelUrl = new URL(`http://127.0.0.1:${address.port}/v1`)

			const turn1 = await runAntigravityStep(
				{
					python,
					model: "fixture",
					modelUrl,
					instructions: "Checkfu Antigravity G2 test.",
					input: "Say hello from turn 1.",
					history: [],
					tools: [],
					results: [],
					nativeMode: {
						workspaceDir,
						allowWebSearch: false,
						stateDir,
					},
				},
				AbortSignal.timeout(45_000),
			)
			assert.equal(turn1.type, "reply")
			assert.equal(turn1.text, "antigravity-g2-turn-1")

			const stateEntries = await readdir(stateDir)
			assert.ok(stateEntries.includes("saves"), "Expected explicit save_dir inside stateDir")

			const turn2 = await runAntigravityStep(
				{
					python,
					model: "fixture",
					modelUrl,
					instructions: "Checkfu Antigravity G2 test.",
					input: "Say hello from turn 2.",
					history: [],
					tools: [],
					results: [],
					nativeMode: {
						workspaceDir,
						allowWebSearch: false,
						stateDir,
						...(turn1.antigravityConversationId === undefined
							? {}
							: { conversationId: turn1.antigravityConversationId }),
					},
				},
				AbortSignal.timeout(45_000),
			)
			assert.equal(turn2.type, "reply")
			assert.equal(turn2.text, "antigravity-g2-turn-2")
			assert.equal(requests, 2)
			assert.deepEqual(failures, [])
			process.stdout.write(`antigravity-g2-advertised-tools: ${advertisedTools[0]?.join(",")}\n`)
		} catch (error) {
			if (failures.length === 0) {
				throw error
			}
			throw new AggregateError(failures, "Antigravity G2 did not follow the native scenario.", {
				cause: error,
			})
		} finally {
			provider.closeAllConnections()
			await new Promise<void>((resolve) => {
				provider.close(() => resolve())
			})
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
