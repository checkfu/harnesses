import assert from "node:assert/strict"
import { once } from "node:events"
import { request as httpRequest } from "node:http"
import { it } from "node:test"
import type * as Schema from "effect/Schema"
import { openStepMcp } from "../src/StepMcp.ts"

const token = "step-mcp-fixture"
const headers = {
	accept: "application/json, text/event-stream",
	authorization: `Bearer ${token}`,
	"content-type": "application/json",
	"mcp-protocol-version": "2025-11-25",
}
const tools = [{ name: "lookup", description: "Look up an order.", parameters: {} }]
const callBody = JSON.stringify({
	jsonrpc: "2.0",
	id: 1,
	method: "tools/call",
	params: { name: "lookup" },
})

await it("streams an MCP keepalive before tool completion and aborts the call on disconnect", async ({
	mock,
}) => {
	mock.timers.enable({ apis: ["setInterval"] })
	const started = Promise.withResolvers<AbortSignal>()
	const mcp = await openStepMcp({
		token,
		tools,
		call: async (_name, _args, signal) => {
			started.resolve(signal)
			await once(signal, "abort")
			return { text: "The client disconnected.", isError: true }
		},
	})
	const disconnect = new AbortController()
	const deadline = AbortSignal.timeout(5000)
	try {
		const request = fetch(mcp.url, {
			method: "POST",
			headers,
			body: callBody,
			signal: AbortSignal.any([disconnect.signal, deadline]),
		})
		void request.catch(started.reject)
		const toolSignal = await started.promise
		mock.timers.tick(15_000)
		const response = await request
		assert.equal(response.status, 200)
		assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream\b/u)
		assert.ok(response.body)
		const reader = response.body.getReader()
		try {
			const frame = await reader.read()
			assert.equal(frame.done, false)
			assert.match(new TextDecoder().decode(frame.value), /^:/u)
		} finally {
			reader.releaseLock()
		}
		const interrupted = once(toolSignal, "abort", { signal: deadline })
		disconnect.abort()
		await interrupted
	} finally {
		disconnect.abort()
		await mcp.close()
	}
})

await it("serves only authenticated, bounded POST requests on loopback", async () => {
	let dispatched = 0
	const mcp = await openStepMcp({
		token,
		tools,
		call: async () => {
			dispatched += 1
			return { text: "Order 42.", isError: false }
		},
	})
	const send = (body: string, requestHeaders = headers) =>
		fetch(mcp.url, {
			method: "POST",
			headers: requestHeaders,
			body,
			signal: AbortSignal.timeout(5000),
		})
	try {
		assert.equal(new URL(mcp.url).hostname, "127.0.0.1")
		assert.equal((await send(callBody, { ...headers, authorization: "Bearer wrong" })).status, 401)
		assert.equal((await fetch(mcp.url, { headers, signal: AbortSignal.timeout(5000) })).status, 405)
		assert.equal((await send(callBody + " ".repeat(64 * 1024))).status, 413)
		const chunkedStatus = await new Promise<number | undefined>((resolve, reject) => {
			const request = httpRequest(
				mcp.url,
				{ method: "POST", headers, signal: AbortSignal.timeout(5000) },
				(response) => {
					response.once("error", reject)
					response.once("end", () => resolve(response.statusCode))
					response.resume()
				},
			)
			request.once("error", reject)
			request.write(callBody)
			request.end(" ".repeat(64 * 1024))
		})
		assert.equal(chunkedStatus, 413)
		assert.equal(dispatched, 0)
		const response = await send(callBody.padEnd(64 * 1024))
		assert.equal(response.status, 200)
		assert.match(await response.text(), /Order 42\./u)
		assert.equal(dispatched, 1)
	} finally {
		await mcp.close()
	}
})

await it("forwards params._meta and emits readOnlyHint annotation only when readOnlyHint is true", async () => {
	const receivedMetas: Array<Schema.JsonObject | undefined> = []
	const mcp = await openStepMcp({
		token,
		tools: [
			{ name: "read_only_tool", description: "Read only.", parameters: {}, readOnlyHint: true },
			{ name: "mutating_tool", description: "Mutating.", parameters: {} },
		],
		call: async (_name, _args, _signal, meta) => {
			receivedMetas.push(meta)
			return { text: "ok", isError: false }
		},
	})
	try {
		const listRes = await fetch(mcp.url, {
			method: "POST",
			headers,
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
			signal: AbortSignal.timeout(5000),
		})
		assert.equal(listRes.status, 200)
		const listText = await listRes.text()
		const dataLine = listText
			.split("\n")
			.find((line) => line.startsWith("data: "))
			?.slice(6)
		const parsed = JSON.parse(dataLine ?? listText) as {
			result?: { tools?: Array<{ name: string; annotations?: Schema.JsonObject }> }
		}
		const ro = parsed.result?.tools?.find((t) => t.name === "read_only_tool")
		const mut = parsed.result?.tools?.find((t) => t.name === "mutating_tool")
		assert.deepEqual(ro?.annotations, { readOnlyHint: true })
		assert.equal(mut?.annotations, undefined)

		const callRes = await fetch(mcp.url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "read_only_tool",
					arguments: {},
					_meta: { callId: "call_meta_123", threadId: "thr_abc" },
				},
			}),
			signal: AbortSignal.timeout(5000),
		})
		assert.equal(callRes.status, 200)
		await callRes.text()
		assert.deepEqual(receivedMetas, [{ callId: "call_meta_123", threadId: "thr_abc" }])
	} finally {
		await mcp.close()
	}
})
