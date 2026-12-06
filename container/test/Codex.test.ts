import { CodexAppServerClient } from "@jaminzhou/codex-app-server-client"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { startFakeOpenAIResponsesServer } from "./fixtures/FakeOpenAIResponsesServer.ts"
import { runCodexStep } from "../src/Codex.ts"
import type { CodexStepRequest } from "../src/Codex.ts"

const toolName = "mcp__orders__lookup_order"
const callId = "call_checkfu_order"
const token = "test-codex-route-token"
const receipt = "CHECKFU_ORDER_927"
const input = "Find the receipt for order 42."
const argumentsOfCall = { order: "42" }
const commentary = "Checking the recorded order."
const finalText = `Received ${receipt}.`

await it(
	"continues Codex with a retained tool result in a new App Server process",
	{ timeout: 60_000 },
	async ({ mock }) => {
		const connect = CodexAppServerClient.prototype.connect
		const pluginsEnabled = async (client: CodexAppServerClient, threadId: string | null = null) => {
			const { data } = await client.call("experimentalFeature/list", { threadId })
			return data.find(({ name }) => name === "plugins")?.enabled
		}
		const threadPlugins: Array<ReturnType<typeof pluginsEnabled>> = []
		mock.method(
			CodexAppServerClient.prototype,
			"connect",
			async function (this: CodexAppServerClient) {
				const initialized = await connect.call(this)
				assert.equal(await pluginsEnabled(this), false, "App Server startup configuration")
				this.onNotification("thread/started", ({ thread }) => {
					const feature = pluginsEnabled(this, thread.id)
					void feature.catch(() => undefined)
					threadPlugins.push(feature)
				})
				return initialized
			},
		)
		const provider = await startFakeOpenAIResponsesServer(async ({ body, toolNames }) => {
			await threadPlugins.at(-1)
			const earlier = JSON.stringify(body["input"])
			if (earlier.includes(finalText)) {
				return { kind: "reply", text: "The receipt was confirmed." }
			}
			const name = toolNames.find((name) => /^cf\d+_mcp__orders__lookup_order$/u.test(name))
			assert.ok(name !== undefined)
			return earlier.includes(receipt)
				? {
						kind: "reply",
						text: finalText,
						messages: [
							{ text: commentary, phase: "commentary" },
							{ text: "Unphased progress." },
							{ text: finalText, phase: "final_answer", id: "msg_retained_final" },
							{ text: "Unphased repeat.", id: "msg_retained_final" },
							{ text: "Late progress.", phase: "commentary", id: "msg_retained_final" },
						],
					}
				: { kind: "tool_call", name, arguments: argumentsOfCall, callId }
		})
		const cwd = await mkdtemp(join(tmpdir(), "checkfu-codex-test-"))
		try {
			const request = {
				cwd,
				model: "gpt-5.4",
				effort: "high" as const,
				instructions: "Use the Checkfu order lookup tool.",
				input,
				history: [
					{ role: "user", text: "We are discussing today's order receipts." },
					{ role: "assistant", text: "I am ready to check them." },
				],
				tools: [
					{
						name: toolName,
						description: "Ask the owner for the specified order receipt.",
						parameters: {
							type: "object",
							properties: { order: { type: "string" } },
							required: ["order"],
							additionalProperties: false,
						},
					},
				],
				relay: { origin: provider.baseUrl, token },
				signal: AbortSignal.timeout(45_000),
			} satisfies Omit<CodexStepRequest, "results">
			const asked = await runCodexStep({ ...request, results: [] })
			assert.deepEqual(asked, {
				type: "tool_call",
				id: callId,
				name: toolName,
				arguments: argumentsOfCall,
			})
			assert.equal(provider.requests.length, 1)
			const reply = await runCodexStep({
				...request,
				results: [
					{ id: callId, name: toolName, arguments: argumentsOfCall, text: receipt, isError: false },
				],
			})
			assert.deepEqual(reply, { type: "reply", text: finalText })
			assert.equal(provider.requests.length, 2)
			const restored = provider.requests[1]
			assert.ok(restored !== undefined)
			assert.match(
				JSON.stringify(restored.body.input),
				new RegExp(`"call_id":"${callId}","output":"${receipt}"`),
			)
			assert.ok(restored.userTexts.includes(input))
			assert.ok(restored.assistantTexts.includes("I am ready to check them."))
			assert.deepEqual(
				provider.requests.map(({ authorization }) => authorization),
				[`Bearer ${token}`, `Bearer ${token}`],
			)
			if (reply.type !== "reply") {
				throw new Error("Expected the completed reply.")
			}
			const followup = await runCodexStep({
				...request,
				history: [...request.history, { role: "assistant", text: reply.text }],
				input: "Confirm it.",
				effort: "low",
				results: [],
			})
			assert.deepEqual(followup, { type: "reply", text: "The receipt was confirmed." })
			assert.deepEqual(
				provider.requests.map(
					({ body }) => (body.reasoning as { effort?: string } | undefined)?.effort,
				),
				["high", "high", "low"],
			)
			const prior = provider.requests[2]?.assistantTexts ?? []
			assert.equal(prior.filter((message) => message === finalText).length, 1)
			assert.equal(
				prior.some((message) => message.includes(commentary)),
				false,
			)
			provider.setHandler(async () => {
				await threadPlugins.at(-1)
				return {
					kind: "reply",
					text: "",
					messages: [
						{ text: "", phase: "final_answer" },
						{ text: "", phase: "final_answer" },
					],
				}
			})
			assert.deepEqual(await runCodexStep({ ...request, results: [] }), { type: "reply", text: "" })
			assert.deepEqual(await Promise.all(threadPlugins), [false, false, false, false])
		} finally {
			await provider.close()
			await rm(cwd, { recursive: true, force: true })
		}
	},
)
