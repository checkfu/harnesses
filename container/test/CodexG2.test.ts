import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type * as Schema from "effect/Schema"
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

await it(
	"Codex G2 executes parallel inline Checkfu MCP tools concurrently, finishes sibling inline tools before pausing, and omits checkfu MCP from observedTools",
	{ timeout: 90_000 },
	async () => {
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-codex-par-"))
		const workspaceDir = join(fixture, "workspace")
		const codexHome = join(fixture, "codex-home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(codexHome, { recursive: true })

		const tools = [
			{
				name: "alpha",
				description: "Parallel inline tool A.",
				parameters: { type: "object", properties: { tag: { type: "string" } } },
				readOnlyHint: true,
			},
			{
				name: "beta",
				description: "Parallel inline tool B.",
				parameters: { type: "object", properties: { tag: { type: "string" } } },
				readOnlyHint: true,
			},
			{
				name: "confirm_action",
				description: "Pausing confirmation tool.",
				parameters: { type: "object", properties: { id: { type: "string" } } },
			},
		]

		let modelTurn = 0
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames }) => {
			modelTurn += 1
			const alpha = toolNames.find((n) => n.endsWith("_alpha"))
			const beta = toolNames.find((n) => n.endsWith("_beta"))
			const confirm = toolNames.find((n) => n.endsWith("_confirm_action"))
			assert.ok(alpha !== undefined && beta !== undefined && confirm !== undefined)
			if (modelTurn === 1) {
				// Round 1: two parallel inline Checkfu tools.
				return {
					kind: "tool_calls",
					calls: [
						{ callId: "call_par_1", name: alpha, arguments: { tag: "a" } },
						{ callId: "call_par_2", name: beta, arguments: { tag: "b" } },
					],
				}
			}
			const serialized = JSON.stringify(body.input)
			if (modelTurn === 2) {
				assert.ok(serialized.includes("inline:alpha:a"))
				assert.ok(serialized.includes("inline:beta:b"))
				// Round 2: mixed 1 slow inline + 1 pause in the same model response!
				return {
					kind: "tool_calls",
					calls: [
						{ callId: "call_mix_in", name: alpha, arguments: { tag: "slow" } },
						{ callId: "call_mix_pause", name: confirm, arguments: { id: "ord_9" } },
					],
				}
			}
			return { kind: "reply", text: "unexpected" }
		})

		const startedA = Promise.withResolvers<void>()
		const startedB = Promise.withResolvers<void>()
		const pauseArrived = Promise.withResolvers<void>()
		let active = 0
		let maxConcurrent = 0
		let slowInlineCompleted = false
		const observedReported: Array<unknown> = []

		const relayServer = createServer((req, res) => {
			void (async () => {
				const url = new URL(req.url ?? "/", "http://127.0.0.1")
				const bodyText = await text(req)
				if (url.pathname === "/v1/responses") {
					const upstream = await fetch(`${provider.baseUrl}/responses`, {
						method: "POST",
						headers: {
							authorization: req.headers.authorization ?? "",
							"content-type": "application/json",
						},
						body: bodyText,
					})
					res.writeHead(upstream.status, {
						"content-type": upstream.headers.get("content-type") ?? "text/event-stream",
					})
					if (upstream.body !== null) {
						for await (const chunk of upstream.body) {
							res.write(chunk)
						}
					}
					res.end()
					return
				}
				if (url.pathname === "/observed-tool") {
					observedReported.push(JSON.parse(bodyText))
					res.writeHead(204).end()
					return
				}
				if (url.pathname === "/checkfu-tool") {
					const call = JSON.parse(bodyText) as {
						id: string
						name: string
						arguments: Schema.JsonObject
					}
					if (call.name === "confirm_action") {
						pauseArrived.resolve()
						res
							.writeHead(200, { "content-type": "application/json" })
							.end(JSON.stringify({ kind: "paused" }))
						return
					}
					if (call.arguments["tag"] === "slow") {
						await pauseArrived.promise
						await delay(40)
						slowInlineCompleted = true
						res
							.writeHead(200, { "content-type": "application/json" })
							.end(JSON.stringify({ kind: "result", text: "inline:alpha:slow", isError: false }))
						return
					}
					active += 1
					maxConcurrent = Math.max(maxConcurrent, active)
					try {
						if (call.name === "alpha") {
							startedA.resolve()
							await startedB.promise
						} else {
							startedB.resolve()
							await startedA.promise
						}
						res.writeHead(200, { "content-type": "application/json" }).end(
							JSON.stringify({
								kind: "result",
								text: `inline:${call.name}:${String(call.arguments["tag"])}`,
								isError: false,
							}),
						)
					} finally {
						active -= 1
					}
					return
				}
				res.writeHead(404).end()
			})()
		})
		relayServer.listen(0, "127.0.0.1")
		await once(relayServer, "listening")
		const addr = relayServer.address()
		assert.ok(addr !== null && typeof addr !== "string")

		try {
			const step = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Execute parallel tools.",
				input: "Run alpha and beta, then confirm.",
				history: [],
				tools,
				results: [],
				relay: { origin: `http://127.0.0.1:${addr.port}`, token: "codex-par-token" },
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, codexHome },
			})
			assert.equal(
				maxConcurrent,
				2,
				"Expected Codex MCP server to overlap alpha and beta in parallel",
			)
			assert.equal(
				slowInlineCompleted,
				true,
				"Expected slow sibling inline call to finish before pause",
			)
			assert.deepEqual(step, {
				type: "tool_call",
				id: "call_mix_pause",
				name: "confirm_action",
				arguments: { id: "ord_9" },
			})
			assert.equal(
				observedReported.some((item) => JSON.stringify(item).includes("checkfu:")),
				false,
				"Checkfu-managed MCP calls must not be emitted as observedTools",
			)
		} finally {
			relayServer.closeAllConnections()
			await new Promise<void>((resolve) => {
				relayServer.close(() => {
					resolve()
				})
			})
			await provider.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"Codex G2 persisted thread uses thread/revert + thread/inject_items + empty input for exact multi-round detached waits",
	{ timeout: 90_000 },
	async () => {
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-codex-revert-"))
		const workspaceDir = join(fixture, "workspace")
		const codexHome = join(fixture, "codex-home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(codexHome, { recursive: true })

		const tools = [
			{
				name: "approve_step",
				description: "Approve a step.",
				parameters: { type: "object", properties: { step: { type: "number" } } },
			},
		]

		let reqCount = 0
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames, userTexts }) => {
			reqCount += 1
			const serialized = JSON.stringify(body.input)
			assert.equal(
				userTexts.some((t) => t.includes("Continue the user's request")),
				false,
				"Must never inject synthetic continuation user message",
			)
			assert.equal(
				serialized.includes("turn_aborted"),
				false,
				"thread/revert must strip aborted turn artifacts",
			)
			const approve = toolNames.find((n) => n.endsWith("_approve_step"))
			assert.ok(approve !== undefined)
			if (reqCount === 1) {
				return { kind: "reply", text: "codex-turn-1-secret" }
			}
			assert.ok(serialized.includes("codex-turn-1-secret"), "Must preserve Turn 1 thread context")
			if (reqCount === 2) {
				return { kind: "tool_call", name: approve, arguments: { step: 1 }, callId: "call_rev_1" }
			}
			if (reqCount === 3) {
				assert.ok(serialized.includes("approved:1"))
				return { kind: "tool_call", name: approve, arguments: { step: 2 }, callId: "call_rev_2" }
			}
			assert.ok(serialized.includes("approved:1"))
			assert.ok(serialized.includes("approved:2"))
			return { kind: "reply", text: "codex-turn-2-exact-done" }
		})

		try {
			const relay = { origin: provider.baseUrl, token: "codex-revert-token" }
			const turn1 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Use approve_step when asked.",
				input: "Remember secret from turn 1.",
				history: [],
				tools,
				results: [],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: { workspaceDir, allowWebSearch: false, codexHome },
			})
			assert.equal(turn1.type, "reply")
			assert.ok(turn1.codexThreadId !== undefined)

			// Turn 2 Step 1: pauses on call_rev_1 on the persisted thread.
			const t2Step1 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Use approve_step when asked.",
				input: "Approve both steps.",
				history: [
					{ role: "user", text: "Remember secret from turn 1." },
					{ role: "assistant", text: "codex-turn-1-secret" },
				],
				tools,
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
			assert.deepEqual(t2Step1, {
				type: "tool_call",
				id: "call_rev_1",
				name: "approve_step",
				arguments: { step: 1 },
			})

			// Turn 2 Step 2: reverts aborted turn, injects user + r1, pauses AGAIN on call_rev_2.
			const r1 = {
				id: "call_rev_1",
				name: "approve_step",
				arguments: { step: 1 },
				text: "approved:1",
				isError: false,
			}
			const t2Step2 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Use approve_step when asked.",
				input: "Approve both steps.",
				history: [
					{ role: "user", text: "Remember secret from turn 1." },
					{ role: "assistant", text: "codex-turn-1-secret" },
				],
				tools,
				results: [r1],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					codexHome,
					threadId: turn1.codexThreadId,
				},
			})
			assert.deepEqual(t2Step2, {
				type: "tool_call",
				id: "call_rev_2",
				name: "approve_step",
				arguments: { step: 2 },
			})

			// Turn 2 Step 3: reverts 2nd aborted turn, injects ONLY r2 (r1 preserved before revert!), finishes cleanly.
			const r2 = {
				id: "call_rev_2",
				name: "approve_step",
				arguments: { step: 2 },
				text: "approved:2",
				isError: false,
			}
			const t2Step3 = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Use approve_step when asked.",
				input: "Approve both steps.",
				history: [
					{ role: "user", text: "Remember secret from turn 1." },
					{ role: "assistant", text: "codex-turn-1-secret" },
				],
				tools,
				results: [r1, r2],
				relay,
				signal: AbortSignal.timeout(60_000),
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					codexHome,
					threadId: turn1.codexThreadId,
				},
			})
			assert.equal(t2Step3.type, "reply")
			assert.equal(t2Step3.text, "codex-turn-2-exact-done")
			assert.equal(t2Step3.codexThreadId, turn1.codexThreadId)
			assert.equal(reqCount, 4)
		} finally {
			await provider.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)
