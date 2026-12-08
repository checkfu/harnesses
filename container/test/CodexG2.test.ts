import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { startFakeOpenAIResponsesServer } from "../../src/Testing/OpenAIResponses.ts"
import { runCodexStep } from "../src/Codex.ts"

await it(
	"Codex G2 persists ephemeral:false thread across turns, resumes via thread/resume, and disables web_search under limited networking",
	{ timeout: 90_000 },
	async () => {
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-codex-g2-"))
		const workspaceDir = join(fixture, "workspace")
		const codexHome = join(fixture, "codex-home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(codexHome, { recursive: true })
		await writeFile(join(workspaceDir, "AGENTS.md"), "# Repo rules\nAlways be concise.\n", "utf8")

		let calls = 0
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames }) => {
			calls += 1
			assert.equal(
				toolNames.includes("web_search"),
				false,
				"web_search must be disabled when allowWebSearch is false",
			)
			if (calls === 1) {
				return { kind: "reply", text: "codex-g2-turn-1" }
			}
			const serialized = JSON.stringify(body.input)
			assert.ok(serialized.includes("codex-g2-turn-1"), "Resumed Codex thread must preserve turn 1")
			return { kind: "reply", text: "codex-g2-turn-2" }
		})

		try {
			const relay = { origin: provider.baseUrl, token: "codex-g2-token" }
			const turn1 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Checkfu G2 Codex turn 1.",
				input: "Start task.",
				history: [],
				tools: [],
				results: [],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					codexHome,
				},
			})
			assert.equal(turn1.type, "reply")
			assert.equal(turn1.text, "codex-g2-turn-1")
			assert.ok(turn1.codexThreadId !== undefined && turn1.codexThreadId.length > 0)

			const turn2 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Checkfu G2 Codex turn 2.",
				input: "Continue task.",
				history: [],
				tools: [],
				results: [],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					codexHome,
					threadId: turn1.codexThreadId,
				},
			})
			assert.equal(turn2.type, "reply")
			assert.equal(turn2.text, "codex-g2-turn-2")
			assert.equal(turn2.codexThreadId, turn1.codexThreadId)
		} finally {
			await provider.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
