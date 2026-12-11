import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import type * as Schema from "effect/Schema"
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

const callWithMeta = async (
	url: string,
	token: string,
	name: string,
	args: Schema.JsonObject,
	meta?: Schema.JsonObject,
) => {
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
			params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
		}),
	})
	return response.text()
}

await it("runs concurrent inline tools in parallel, lets sibling inline calls finish before pausing, and batches concurrent pauses", async () => {
	const twoToolsStep = {
		instructions: "",
		input: "Run in parallel.",
		history: [],
		tools: [
			{ name: "alpha", description: "Alpha.", parameters: {}, readOnlyHint: true },
			{ name: "beta", description: "Beta.", parameters: {} },
		],
		results: [],
	}

	// 1. Two concurrent inline calls overlap genuinely (barrier proves concurrency).
	const startedA = Promise.withResolvers<void>()
	const startedB = Promise.withResolvers<void>()
	let active = 0
	let maxConcurrent = 0
	const inlineResult = await runManagedStep(
		twoToolsStep,
		AbortSignal.timeout(10_000),
		async ({ mcp }) => {
			const [resA, resB] = await Promise.all([
				callWithMeta(mcp.url, mcp.token, "alpha", { n: 1 }, { callId: "call_inline_a" }),
				callWithMeta(mcp.url, mcp.token, "beta", { n: 2 }, { callId: "call_inline_b" }),
			])
			assert.match(resA, /inline:alpha/u)
			assert.match(resB, /inline:beta/u)
			return "Both inline finished."
		},
		undefined,
		false,
		{
			execute: async (toolCall) => {
				active += 1
				maxConcurrent = Math.max(maxConcurrent, active)
				try {
					if (toolCall.name === "alpha") {
						startedA.resolve()
						await startedB.promise
					} else {
						startedB.resolve()
						await startedA.promise
					}
					return { kind: "result", text: `inline:${toolCall.name}`, isError: false }
				} finally {
					active -= 1
				}
			},
		},
	)
	assert.deepEqual(inlineResult, { type: "reply", text: "Both inline finished." })
	assert.equal(maxConcurrent, 2)

	// 2. Mixed 1 slow inline + 1 fast pause: slow inline MUST finish before pause resolves.
	const pauseStarted = Promise.withResolvers<void>()
	let inlineDone = false
	const mixedResult = await runManagedStep(
		twoToolsStep,
		AbortSignal.timeout(10_000),
		async ({ mcp, signal }) => {
			const slowInline = callWithMeta(
				mcp.url,
				mcp.token,
				"alpha",
				{ n: 1 },
				{ callId: "call_slow_in" },
			)
			void callWithMeta(mcp.url, mcp.token, "beta", { n: 2 }, { callId: "call_fast_p" }).catch(
				() => "",
			)
			const inlineText = await slowInline
			assert.match(inlineText, /slow-inline-ok/u)
			inlineDone = true
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => {
					resolve()
				})
			})
			return "unreachable"
		},
		undefined,
		false,
		{
			execute: async (toolCall) => {
				if (toolCall.name === "beta") {
					pauseStarted.resolve()
					return { kind: "paused" }
				}
				await pauseStarted.promise
				await setTimeout(40)
				return { kind: "result", text: "slow-inline-ok", isError: false }
			},
		},
	)
	assert.equal(inlineDone, true)
	assert.deepEqual(mixedResult, {
		type: "tool_call",
		id: "call_fast_p",
		name: "beta",
		arguments: { n: 2 },
	})

	// 3. Two simultaneous pauses batch into { type: "tool_calls", calls } preserving _meta.callId.
	const batchedResult = await runManagedStep(
		twoToolsStep,
		AbortSignal.timeout(10_000),
		async ({ mcp, signal }) => {
			void callWithMeta(mcp.url, mcp.token, "alpha", { which: 1 }, { callId: "call_p1" }).catch(
				() => "",
			)
			void callWithMeta(mcp.url, mcp.token, "beta", { which: 2 }, { callId: "call_p2" }).catch(
				() => "",
			)
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => {
					resolve()
				})
			})
			return "unreachable"
		},
	)
	assert.equal(batchedResult.type, "tool_calls")
	assert.deepEqual(
		[...batchedResult.calls].sort((a, b) => a.id.localeCompare(b.id)),
		[
			{ id: "call_p1", name: "alpha", arguments: { which: 1 } },
			{ id: "call_p2", name: "beta", arguments: { which: 2 } },
		],
	)
})
