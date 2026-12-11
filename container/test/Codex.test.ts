import { CodexAppServerClient } from "@jaminzhou/codex-app-server-client"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { startFakeOpenAIResponsesServer } from "../../src/Testing/OpenAIResponses.ts"
import {
	hostNoteReply,
	hostNoteResult,
} from "../../test/standalone/conformance/host-tool-result.ts"
import { codexEffort, runCodexStep } from "../src/Codex.ts"
import type { CodexStepRequest } from "../src/Codex.ts"
import {
	assertNoAmbientDiscovery,
	plantAmbientDiscovery,
	useAmbientDiscovery,
} from "./NativeDiscovery.ts"

const toolName = "mcp__orders__lookup_order"
const callId = "call_checkfu_order"
const token = "test-codex-route-token"
const receipt = hostNoteResult("42")
const input = "Find the receipt for order 42."
const argumentsOfCall = { order: "42" }
const oversizedCallId = "call_oversized_order"
const oversizedArguments = { order: "x".repeat(17_000) }
const commentary = "Checking the recorded order."
const finalText = hostNoteReply
const image = {
	media_type: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
} as const

const runFixtureReply = (origin: string, input: string) =>
	runCodexStep({
		model: "gpt-5.4",
		instructions: "Reply to the fixture user.",
		input,
		history: [],
		tools: [],
		results: [],
		relay: { origin, token },
		signal: AbortSignal.timeout(45_000),
	})

await it(
	"preserves a provider failure without resending the Codex request",
	{ timeout: 60_000 },
	async () => {
		const provider = await startFakeOpenAIResponsesServer(({ id }) =>
			id === 1
				? { kind: "http_error", status: 500, message: "Controlled provider failure." }
				: { kind: "reply", text: finalText },
		)
		try {
			await assert.rejects(
				runFixtureReply(provider.baseUrl, "First admitted request."),
				/Codex did not complete the admitted step\./u,
			)
			assert.deepEqual(
				provider.requests.map(({ lastUserText }) => lastUserText),
				["First admitted request."],
			)
			assert.deepEqual(await runFixtureReply(provider.baseUrl, "Independent follow-up."), {
				type: "reply",
				text: finalText,
			})
			assert.deepEqual(
				provider.requests.map(({ lastUserText }) => lastUserText),
				["First admitted request.", "Independent follow-up."],
			)
		} finally {
			await provider.close()
		}
	},
)

await it("does not resend a truncated Codex response stream", { timeout: 60_000 }, async () => {
	const requests: Array<string | undefined> = []
	const relay = createServer((request, response) => {
		request.resume()
		request.once("end", () => {
			requests.push(request.url)
			if (requests.length > 1) {
				response.writeHead(400, { "content-type": "application/json" })
				response.end(JSON.stringify({ error: { message: "Unexpected retry." } }))
				return
			}
			response.writeHead(200, { "content-type": "text/event-stream" })
			const created = {
				type: "response.created",
				response: { id: "resp_interrupted", status: "in_progress" },
			}
			response.end(`event: response.created\ndata: ${JSON.stringify(created)}\n\n`)
		})
	})
	relay.listen(0, "127.0.0.1")
	await once(relay, "listening")
	try {
		const address = relay.address()
		assert.ok(address !== null && typeof address === "object")
		await assert.rejects(
			runFixtureReply(`http://127.0.0.1:${address.port}`, "Interrupted response."),
		)
		assert.deepEqual(requests, ["/v1/responses"])
	} finally {
		relay.closeAllConnections()
		relay.close()
	}
})

await it(
	"refuses oversized tool arguments and admits a shorter call in the same Codex step",
	{ timeout: 60_000 },
	async () => {
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames }) => {
			const name = toolNames.find((name) => name.endsWith(toolName))
			assert.ok(name !== undefined)
			assert.ok(Array.isArray(body.input))
			const output = body.input.find(
				(item) =>
					item !== null &&
					typeof item === "object" &&
					"type" in item &&
					item.type === "function_call_output" &&
					"call_id" in item &&
					item.call_id === oversizedCallId,
			)
			if (output === undefined) {
				return { kind: "tool_call", name, arguments: oversizedArguments, callId: oversizedCallId }
			}
			assert.match(JSON.stringify(output), /over 16384 characters/u)
			return { kind: "tool_call", name, arguments: argumentsOfCall, callId }
		})
		try {
			const result = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Use the Checkfu order lookup tool.",
				input,
				history: [],
				tools: [
					{
						name: toolName,
						description: "Find an order.",
						parameters: {
							type: "object",
							properties: { order: { type: "string" } },
							required: ["order"],
						},
					},
				],
				results: [],
				relay: { origin: provider.baseUrl, token },
				signal: AbortSignal.timeout(45_000),
			})
			assert.equal(result.type === "tool_call" ? result.id : undefined, callId)
			assert.deepEqual(result, {
				type: "tool_call",
				id: callId,
				name: toolName,
				arguments: argumentsOfCall,
			})
			assert.equal(provider.requests.length, 2)
		} finally {
			await provider.close()
		}
	},
)

await it(
	"continues Codex with the original image and retained result in a new App Server process",
	{ timeout: 60_000 },
	async ({ mock }) => {
		const connect = CodexAppServerClient.prototype.connect
		const features = async (client: CodexAppServerClient, threadId: string | null = null) => {
			const { data } = await client.call("experimentalFeature/list", { threadId })
			return {
				plugins: data.find(({ name }) => name === "plugins")?.enabled,
				memories: data.find(({ name }) => name === "memories")?.enabled,
			}
		}
		const threadFeatures: Array<ReturnType<typeof features>> = []
		mock.method(
			CodexAppServerClient.prototype,
			"connect",
			async function (this: CodexAppServerClient) {
				const initialized = await connect.call(this)
				assert.equal((await features(this)).plugins, false, "App Server startup configuration")
				this.onNotification("thread/started", ({ thread }) => {
					const feature = features(this, thread.id)
					void feature.catch(() => undefined)
					threadFeatures.push(feature)
				})
				return initialized
			},
		)
		const provider = await startFakeOpenAIResponsesServer(async ({ body, toolNames }) => {
			await threadFeatures.at(-1)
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
		const fixture = await mkdtemp(join(tmpdir(), "checkfu-codex-test-"))
		const cwd = join(fixture, "workspace")
		const ambientRequests: Array<string> = []
		const ambient = createServer((request, response) => {
			ambientRequests.push(request.url ?? "")
			response.writeHead(404).end()
		})
		ambient.listen(0, "127.0.0.1")
		let restore = () => {}
		try {
			await once(ambient, "listening")
			const address = ambient.address()
			assert.ok(address !== null && typeof address !== "string")
			const home = join(fixture, "home")
			await plantAmbientDiscovery(home, cwd, `http://127.0.0.1:${address.port}/unadmitted`)
			restore = useAmbientDiscovery(home, cwd)
			const request = {
				model: "gpt-5.4",
				effort: "high" as const,
				instructions: "Use the Checkfu order lookup tool.",
				input,
				images: [image],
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
			for (const { body } of provider.requests) {
				assert.ok(Array.isArray(body.input))
				const userContent = body.input.flatMap((item) =>
					item !== null &&
					typeof item === "object" &&
					"role" in item &&
					item.role === "user" &&
					"content" in item &&
					Array.isArray(item.content)
						? item.content
						: [],
				)
				const images = userContent.flatMap((part) =>
					part !== null &&
					typeof part === "object" &&
					"type" in part &&
					part.type === "input_image" &&
					"image_url" in part
						? [part.image_url]
						: [],
				)
				assert.deepEqual(images, ["data:image/png;base64," + image.data])
			}
			const restored = provider.requests[1]
			assert.ok(restored !== undefined)
			const inputItems = restored.body.input
			assert.ok(Array.isArray(inputItems))
			const toolResults = inputItems.filter(
				(item) =>
					item !== null &&
					typeof item === "object" &&
					"type" in item &&
					item.type === "function_call_output",
			)
			assert.equal(toolResults.length, 1)
			assert.partialDeepStrictEqual(toolResults[0], { call_id: callId, output: receipt })
			assert.ok(restored.userTexts.includes(input))
			assert.equal(
				restored.userTexts.some((text) => text.includes("Continue the user's request")),
				false,
				"Exact detached wait must never inject a synthetic user continuation prompt.",
			)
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
				images: [],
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
				await threadFeatures.at(-1)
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
			for (const { body, toolNames } of provider.requests) {
				assertNoAmbientDiscovery(body)
				const rawTools = body["tools"]
				assert.ok(Array.isArray(rawTools))
				for (const tool of rawTools as ReadonlyArray<unknown>) {
					assert.ok(typeof tool === "object" && tool !== null && "type" in tool)
					assert.notEqual(tool.type, "local_shell")
					assert.notEqual(tool.type, "shell")
				}
				assert.ok(
					["exec_command", "shell", "shell_command", "write_stdin"].every(
						(tool) => !toolNames.includes(tool),
					),
					"The app-server offered its native shell.",
				)
			}
			assert.deepEqual(ambientRequests, [])
			assert.deepEqual(
				await Promise.all(threadFeatures),
				Array.from({ length: 4 }, () => ({ plugins: false, memories: false })),
			)
		} finally {
			restore()
			ambient.closeAllConnections()
			await new Promise<void>((resolve) => {
				ambient.close(() => resolve())
			})
			await provider.close()
			await rm(fixture, { recursive: true, force: true })
		}
	},
)

await it(
	"clamps max effort to xhigh before dispatching a Codex turn",
	{ timeout: 60_000 },
	async () => {
		assert.equal(codexEffort(undefined), undefined)
		assert.equal(codexEffort("low"), "low")
		assert.equal(codexEffort("medium"), "medium")
		assert.equal(codexEffort("high"), "high")
		assert.equal(codexEffort("xhigh"), "xhigh")
		assert.equal(codexEffort("max"), "xhigh")
		const provider = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: finalText,
		}))
		try {
			const reply = await runCodexStep({
				model: "gpt-5.4",
				effort: "max",
				instructions: "Reply to the fixture user.",
				input: "Use maximum effort.",
				history: [],
				tools: [],
				results: [],
				relay: { origin: provider.baseUrl, token },
				signal: AbortSignal.timeout(45_000),
			})
			assert.deepEqual(reply, { type: "reply", text: finalText })
			assert.deepEqual(
				provider.requests.map(
					({ body }) => (body.reasoning as { effort?: string } | undefined)?.effort,
				),
				["xhigh"],
			)
		} finally {
			await provider.close()
		}
	},
)

await it(
	"batches two simultaneous Codex Checkfu tool pauses into tool_calls and resumes with zero synthetic user message",
	{ timeout: 60_000 },
	async () => {
		const tools = [
			{
				name: "mcp__orders__alpha",
				description: "Lookup alpha.",
				parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			},
			{
				name: "mcp__orders__beta",
				description: "Lookup beta.",
				parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			},
		]
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames }) => {
			const serialized = JSON.stringify(body.input)
			if (serialized.includes("alpha:ok") && serialized.includes("beta:ok")) {
				return { kind: "reply", text: "Both batched results received." }
			}
			const alpha = toolNames.find((n) => n.endsWith("_mcp__orders__alpha"))
			const beta = toolNames.find((n) => n.endsWith("_mcp__orders__beta"))
			assert.ok(alpha !== undefined && beta !== undefined)
			return {
				kind: "tool_calls",
				calls: [
					{ callId: "call_batch_a", name: alpha, arguments: { key: "a" } },
					{ callId: "call_batch_b", name: beta, arguments: { key: "b" } },
				],
			}
		})
		try {
			const first = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Call both tools in parallel.",
				input: "Fetch alpha and beta.",
				history: [],
				tools,
				results: [],
				relay: { origin: provider.baseUrl, token },
				signal: AbortSignal.timeout(45_000),
			})
			assert.equal(first.type, "tool_calls")
			assert.deepEqual(
				[...first.calls].sort((a, b) => a.id.localeCompare(b.id)),
				[
					{ id: "call_batch_a", name: "mcp__orders__alpha", arguments: { key: "a" } },
					{ id: "call_batch_b", name: "mcp__orders__beta", arguments: { key: "b" } },
				],
			)
			const resumed = await runCodexStep({
				model: "gpt-5.4",
				instructions: "Call both tools in parallel.",
				input: "Fetch alpha and beta.",
				history: [],
				tools,
				results: [
					{
						id: "call_batch_a",
						name: "mcp__orders__alpha",
						arguments: { key: "a" },
						text: "alpha:ok",
						isError: false,
					},
					{
						id: "call_batch_b",
						name: "mcp__orders__beta",
						arguments: { key: "b" },
						text: "beta:ok",
						isError: false,
					},
				],
				relay: { origin: provider.baseUrl, token },
				signal: AbortSignal.timeout(45_000),
			})
			assert.deepEqual(resumed, { type: "reply", text: "Both batched results received." })
			assert.equal(provider.requests.length, 2)
			const secondReq = provider.requests[1]!
			assert.equal(
				secondReq.userTexts.some((t) => t.includes("Continue the user's request")),
				false,
			)
			assert.ok(secondReq.userTexts.includes("Fetch alpha and beta."))
		} finally {
			await provider.close()
		}
	},
)
