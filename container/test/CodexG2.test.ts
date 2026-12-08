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

await it(
	"Codex native mode defers Checkfu dynamic tools cleanly, completes on resume, and reuses the finished thread on turn 2",
	{ timeout: 90_000 },
	async () => {
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-codex-tool-"))
		const workspaceDir = join(fixture, "workspace")
		const codexHome = join(fixture, "codex-home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(codexHome, { recursive: true })

		const tools = [
			{
				name: "confirm_order",
				description: "Confirm an order.",
				parameters: { type: "object", properties: {} },
			},
		]

		let calls = 0
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames }) => {
			calls += 1
			const dynamic = toolNames.find((n) => n.endsWith("_confirm_order"))
			assert.ok(dynamic !== undefined, `Expected aliased confirm_order in ${toolNames.join(",")}`)
			if (calls === 1) {
				return { kind: "tool_call", name: dynamic, arguments: {}, callId: "call_codex_1" }
			}
			const serialized = JSON.stringify(body.input)
			if (calls === 2) {
				assert.ok(serialized.includes("order:approved"), "Expected injected Checkfu tool result")
				return { kind: "reply", text: "codex-step-done" }
			}
			assert.ok(
				serialized.includes("codex-step-done"),
				"Expected turn 2 to resume completed thread",
			)
			return { kind: "reply", text: "codex-turn-2-done" }
		})

		try {
			const relay = { origin: provider.baseUrl, token: "codex-tool-token" }
			const step1 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Confirm the order.",
				input: "Run confirm.",
				history: [],
				tools,
				results: [],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, codexHome },
			})
			assert.equal(step1.type, "tool_call")
			assert.equal(step1.name, "confirm_order")
			assert.equal(step1.codexThreadId, undefined)

			const step2 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Confirm the order.",
				input: "Run confirm.",
				history: [],
				tools,
				results: [
					{
						id: step1.id,
						name: step1.name,
						arguments: step1.arguments,
						text: "order:approved",
						isError: false,
					},
				],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, codexHome },
			})
			assert.equal(step2.type, "reply")
			assert.equal(step2.text, "codex-step-done")
			assert.ok(step2.codexThreadId !== undefined && step2.codexThreadId.length > 0)

			const turn2 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Confirm the order.",
				input: "Follow up.",
				history: [
					{ role: "user", text: "Run confirm." },
					{ role: "assistant", text: "codex-step-done" },
				],
				tools,
				results: [],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					codexHome,
					threadId: step2.codexThreadId,
				},
			})
			assert.equal(turn2.type, "reply")
			assert.equal(turn2.text, "codex-turn-2-done")
			assert.equal(turn2.codexThreadId, step2.codexThreadId)
		} finally {
			await provider.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
