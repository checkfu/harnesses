import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import * as Schema from "effect/Schema"
import { managedStepPrompt } from "../../src/Protocol/Native.ts"
import { runAntigravityStep } from "../src/Antigravity.ts"
import { runGrokStep } from "../src/Grok.ts"

const acpFixture = `
	const { createInterface } = require("node:readline")
	const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
	let instructions
	createInterface({ input: process.stdin }).on("line", (line) => {
		const { id, method, params } = JSON.parse(line)
		if (method === "initialize") {
			send({ id, result: { protocolVersion: params.protocolVersion } })
		}
		if (method === "session/new") {
			instructions = params._meta?.systemPromptOverride
			send({ id, result: { sessionId: "fixture" } })
		}
		if (method === "session/prompt") {
			const text = JSON.stringify({
				instructions,
				prompt: params.prompt[0].text,
				imageCount: params.prompt.filter(({ type }) => type === "image").length,
			})
			send({ method: "session/update", params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }
			} })
			send({ id, result: { stopReason: "end_turn" } })
		}
	})
`

const sdkFixture = `
	const { text } = require("node:stream/consumers")
	text(process.stdin).then((input) => {
		const { instructions, prompt, images } = JSON.parse(input)
		const reply = { instructions, prompt, imageCount: images?.length ?? 0 }
		process.stdout.write(JSON.stringify({ text: JSON.stringify(reply) }))
	})
`

const decodeWire = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			instructions: Schema.String,
			prompt: Schema.fromJsonString(
				Schema.Struct({
					task: Schema.String,
					history: Schema.Array(Schema.Struct({ role: Schema.String, text: Schema.String })),
					completed_tool_calls: Schema.Array(Schema.Struct({ result: Schema.String })),
				}),
			),
		}),
	),
)

for (const engine of ["ACP", "Python SDK"] as const) {
	await it(`sends workspace instructions through ${engine} only when tools are registered`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "checkfu-native-prompt-test-"))
		try {
			const executable = join(directory, "prompt-fixture.cjs")
			const acp = engine === "ACP"
			await writeFile(executable, `#!${process.execPath}\n${acp ? acpFixture : sdkFixture}`, {
				mode: 0o700,
			})
			const input = "Finish the request using the supplied result."
			const instructions = "Explain the purpose of a workspace tool if asked."
			const history = [
				{ role: "user", text: "Remember the earlier request." },
				{ role: "assistant", text: "The earlier reply is published." },
			] as const
			const receipt = "The previous tool result is authoritative."
			const tool = {
				name: "lookup",
				description: "Perform a lookup.",
				parameters: { type: "object" },
			}
			const url = new URL("http://127.0.0.1:1")
			for (const tools of [[], [tool]]) {
				const step = {
					model: "fixture",
					instructions,
					input,
					history,
					tools,
					results: [
						{ id: "recorded", name: tool.name, arguments: {}, text: receipt, isError: false },
					],
				}
				const signal = AbortSignal.timeout(5000)
				const result = acp
					? await runGrokStep(
							{ ...step, executable, relay: { baseUrl: url, token: "fixture" } },
							signal,
						)
					: await runAntigravityStep({ ...step, python: executable, modelUrl: url }, signal)
				assert.equal(result.type, "reply")
				const wire = decodeWire(result.text)
				assert.ok(wire.instructions.includes(instructions))
				assert.ok(
					wire.instructions.includes("The supplied completed tool calls are authoritative."),
				)
				assert.equal(wire.prompt.task, input)
				assert.deepEqual(wire.prompt.history, history)
				assert.deepEqual(wire.prompt.completed_tool_calls, [{ result: receipt }])
				assert.equal(JSON.parse(JSON.parse(result.text).prompt).tools, undefined)
				const enabled = tools.length > 0
				assert.equal(
					wire.instructions.includes("Use Checkfu's MCP tools for all workspace operations."),
					enabled,
				)
				if (acp) {
					assert.equal(wire.instructions.includes("Use GetMcpTools to discover tools"), enabled)
					assert.equal(wire.instructions.includes("CallMcpTool to call them"), enabled)
				}
			}
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	})
}

for (const engine of ["ACP", "Python SDK"] as const) {
	await it(`uses the older relay's wrapped image prompt through ${engine} with or without tools`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "checkfu-native-image-prompt-"))
		try {
			const executable = join(directory, "prompt-fixture.cjs")
			const acp = engine === "ACP"
			await writeFile(executable, `#!${process.execPath}\n${acp ? acpFixture : sdkFixture}`, {
				mode: 0o700,
			})
			const tool = {
				name: "lookup",
				description: "Look up a note.",
				parameters: { type: "object" },
			}
			const modelUrl = new URL("http://127.0.0.1:1/v1")
			for (const tools of [[], [tool]]) {
				const step = {
					model: "fixture",
					instructions: "",
					input: "Read one image.",
					history: [],
					tools,
					results: [],
					images: [{ media_type: "image/png" as const, data: "aW1hZ2U=" }],
					nativeMode: { workspaceDir: join(directory, "work"), allowWebSearch: false },
				}
				const signal = AbortSignal.timeout(5000)
				const result = acp
					? await runGrokStep(
							{ ...step, executable, relay: { baseUrl: modelUrl, token: "fixture" } },
							signal,
						)
					: await runAntigravityStep({ ...step, python: executable, modelUrl }, signal)
				assert.equal(result.type, "reply")
				const wire = JSON.parse(result.text)
				assert.equal(wire.prompt, managedStepPrompt(step))
				assert.equal(wire.imageCount, 1)
			}
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	})
}
