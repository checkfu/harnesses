import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import cloudflare from "@alchemy.run/cloudflare-runtime/rolldown"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { rolldown } from "rolldown"
import { hostNoteReply, hostNoteResult } from "./conformance/host-tool-result.ts"

const tool = {
	name: "read_host_note",
	description: "Read the host's note.",
	parameters: { type: "object" },
}
const toolCall = {
	id: "note",
	type: "function",
	function: { name: tool.name, arguments: '{"note":"Vancouver"}' },
}
const toolResult = {
	id: toolCall.id,
	name: tool.name,
	arguments: { note: "Vancouver" },
	text: hostNoteResult("Vancouver"),
	is_error: false,
}
const token = "fixture-harness-token"

export const verifyStarter = async ({ compatibilityDate, directory }) => {
	const script = join(directory, "starter.mjs")
	let worker
	let dispatched = 0
	try {
		const bundle = await rolldown({
			input: "node_modules/@checkfu/harnesses/examples/custom-harness/worker.mjs",
			plugins: [cloudflare({ compatibilityDate, compatibilityFlags: [] })],
		})
		try {
			await bundle.write({ file: script, format: "esm", codeSplitting: false })
		} finally {
			await bundle.close()
		}
		worker = new Miniflare(
			convertV4MiniflareOptions({
				compatibilityDate,
				modulesRoot: directory,
				modules: [{ type: "ESModule", path: script }],
				bindings: { HARNESS_TOKEN: token, OPENAI_API_KEY: "fixture-openai-key" },
				outboundService: async (request) => {
					dispatched++
					assert.equal(request.url, "https://api.openai.com/v1/chat/completions")
					assert.equal(request.headers.get("authorization"), "Bearer fixture-openai-key")
					const body = await request.json()
					assert.equal(body.model, "gpt-4o-mini")
					assert.equal(body.tools[0].function.name, tool.name)
					const latest = body.messages.at(-1)
					if (latest?.role === "tool") {
						assert.equal(latest.tool_call_id, toolResult.id)
						assert.deepEqual(JSON.parse(latest.content), {
							text: toolResult.text,
							is_error: false,
							truncated: false,
						})
						return Response.json({
							choices: [{ finish_reason: "stop", message: { content: hostNoteReply } }],
						})
					}
					return Response.json({
						choices: [{ finish_reason: "tool_calls", message: { tool_calls: [toolCall] } }],
					})
				},
			}),
		)
		const post = (body, authorization) =>
			worker.dispatchFetch("https://starter.test", {
				method: "POST",
				headers: { authorization },
				body: JSON.stringify(body),
			})
		assert.equal((await post({ version: 1 }, "Bearer incorrect-token")).status, 401)
		assert.equal((await post({ version: 1 }, `Bearer ${token}`)).status, 400)
		assert.equal(dispatched, 0)

		const step = {
			version: 1,
			session_id: "fixture",
			operation_id: "turn:1",
			step: 1,
			model: "gpt-4o-mini",
			system: null,
			input: "Read the Vancouver host note.",
			history: [],
			tools: [tool],
			tool_results: [],
		}
		const call = await post(step, `Bearer ${token}`)
		assert.equal(call.status, 200)
		assert.deepEqual(await call.json(), {
			version: 1,
			type: "tool_call",
			id: toolResult.id,
			name: toolResult.name,
			arguments: toolResult.arguments,
		})
		const reply = await post({ ...step, step: 2, tool_results: [toolResult] }, `Bearer ${token}`)
		assert.equal(reply.status, 200)
		assert.deepEqual(await reply.json(), { version: 1, type: "reply", text: hostNoteReply })
		assert.equal(dispatched, 2)
	} finally {
		await worker?.dispose()
		await rm(directory, { recursive: true, force: true })
	}
}
