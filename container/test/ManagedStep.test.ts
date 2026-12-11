import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { runManagedStep } from "../src/ManagedStep.ts"

const step = {
	instructions: "",
	input: "Run it.",
	history: [],
	tools: [{ name: "codemode", description: "Run a script.", parameters: {} }],
	results: [],
}

const call = async (url: string, token: string, code: string) => {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"mcp-protocol-version": "2025-11-25",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "codemode", arguments: { code } },
		}),
	})
	return response.text()
}

await it("answers an oversized call with a tool error and keeps the step going", async () => {
	const result = await runManagedStep(step, AbortSignal.timeout(10_000), async ({ mcp }) => {
		const answer = await call(mcp.url, mcp.token, "x".repeat(17_000))
		assert.match(answer, /"isError":true/u)
		assert.match(answer, /over 16384 characters/u)
		return "Recovered."
	})
	assert.deepEqual(result, { type: "reply", text: "Recovered." })
})

await it("keeps the captured tool call pending until the runner stops", async () => {
	let answeredDuringShutdown = false
	const result = await runManagedStep(
		step,
		AbortSignal.timeout(10_000),
		async ({ mcp, signal }) => {
			const answer = call(mcp.url, mcp.token, "return 1").then(
				() => true,
				() => true,
			)
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve())
			})
			answeredDuringShutdown = await Promise.race([answer, setTimeout(100, false)])
			return "unreachable"
		},
	)
	assert.equal(
		answeredDuringShutdown,
		false,
		"The runner could send another model request before stopping.",
	)
	assert.equal(result.type, "tool_call")
	assert.deepEqual(result.type === "tool_call" ? result.arguments : undefined, { code: "return 1" })
})
