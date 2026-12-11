import assert from "node:assert/strict"
import type * as Schema from "effect/Schema"
import { once } from "node:events"
import { createServer } from "node:http"
import { describe, it } from "node:test"
import { executeInlineCheckfuTool } from "../src/InlineTool.ts"
import { directManagedPrompt, runManagedStep } from "../src/ManagedStep.ts"

const startMockRelay = async (
	handler: (call: { id: string; name: string; arguments: Schema.JsonObject }) => Schema.Json,
) => {
	const received: Array<{ id: string; name: string; arguments: Schema.JsonObject }> = []
	const server = createServer(
		(request, response) =>
			void (async () => {
				if (request.url === "/checkfu-tool" && request.method === "POST") {
					const chunks: Array<Buffer> = []
					for await (const chunk of request) {
						chunks.push(Buffer.from(chunk))
					}
					const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
						id: string
						name: string
						arguments: Schema.JsonObject
					}
					received.push(body)
					response.writeHead(200, { "content-type": "application/json" })
					response.end(JSON.stringify(handler(body)))
					return
				}
				response.writeHead(404).end()
			})(),
	)
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Expected numeric port")
	}
	return {
		origin: `http://127.0.0.1:${address.port}`,
		received,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
				server.closeAllConnections()
			}),
	}
}

const callMcp = async (
	url: string,
	token: string,
	id: number,
	name: string,
	args: unknown,
	signal: AbortSignal,
) => {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name, arguments: args },
		}),
		signal,
	})
	assert.equal(response.status, 200)
	const raw = await response.text()
	const jsonLine = raw
		.split("\n")
		.find((line) => line.startsWith("data: "))
		?.slice(6)
	return JSON.parse(jsonLine ?? raw) as {
		result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean }
	}
}

await describe("inline Checkfu tools in container runner", async () => {
	await it("retains the wrapped prompt for images regardless of native session reuse", () => {
		const step = {
			instructions: "Use the image.",
			input: "Read the attached image.",
			history: [],
			tools: [{ name: "note", description: "Save a note", parameters: { type: "object" } }],
			results: [],
		}
		const withImages = {
			...step,
			images: [{ media_type: "image/png" as const, data: "AA==" }],
		}
		assert.equal(directManagedPrompt(step, false), step.input)
		assert.equal(directManagedPrompt(step, true), step.input)
		for (const tools of [withImages.tools, []]) {
			const input = { ...withImages, tools }
			assert.equal(directManagedPrompt(input, false), undefined)
			assert.equal(directManagedPrompt(input, true), undefined)
		}
	})

	await it("executes multiple auto-approved Checkfu MCP tools inline in one engine invocation", async () => {
		const relay = await startMockRelay((call) => ({
			kind: "result",
			text: `inline:${call.name}:${String(call.arguments["text"] ?? "")}`,
			isError: false,
		}))
		try {
			let engineStarts = 0
			const outcome = await runManagedStep(
				{
					instructions: "Use echo twice.",
					input: "Echo alpha then beta.",
					history: [],
					tools: [
						{
							name: "mcp__srv__echo",
							description: "Echo text",
							parameters: { type: "object", properties: { text: { type: "string" } } },
						},
					],
					results: [],
				},
				new AbortController().signal,
				async ({ mcp, prompt, signal }) => {
					engineStarts += 1
					assert.equal(prompt, "Echo alpha then beta.")
					const first = await callMcp(
						mcp.url,
						mcp.token,
						1,
						"mcp__srv__echo",
						{ text: "alpha" },
						signal,
					)
					assert.equal(first.result?.content?.[0]?.text, "inline:mcp__srv__echo:alpha")
					assert.equal(first.result?.isError, false)
					const second = await callMcp(
						mcp.url,
						mcp.token,
						2,
						"mcp__srv__echo",
						{ text: "beta" },
						signal,
					)
					assert.equal(second.result?.content?.[0]?.text, "inline:mcp__srv__echo:beta")
					assert.equal(second.result?.isError, false)
					return "Both inline calls succeeded."
				},
				undefined,
				false,
				{
					execute: (call, signal) =>
						executeInlineCheckfuTool({ origin: relay.origin, token: "tok" }, call, signal),
					prompt: "Echo alpha then beta.",
				},
			)
			assert.equal(engineStarts, 1)
			assert.deepEqual(outcome, { type: "reply", text: "Both inline calls succeeded." })
			assert.equal(relay.received.length, 2)
		} finally {
			await relay.close()
		}
	})

	await it("exits with tool_call using the exact preflight call id when Checkfu returns paused", async () => {
		const relay = await startMockRelay(() => ({ kind: "paused" }))
		try {
			const outcome = await runManagedStep(
				{
					instructions: "Confirm action.",
					input: "Run confirm.",
					history: [],
					tools: [
						{
							name: "mcp__srv__confirm",
							description: "Confirm",
							parameters: { type: "object" },
						},
					],
					results: [],
				},
				new AbortController().signal,
				async ({ mcp, signal }) => {
					await callMcp(mcp.url, mcp.token, 1, "mcp__srv__confirm", { ok: true }, signal)
					return "should not finish"
				},
				undefined,
				false,
				{
					execute: (call, signal) =>
						executeInlineCheckfuTool({ origin: relay.origin, token: "tok" }, call, signal),
				},
			)
			assert.equal(outcome.type, "tool_call")
			assert.equal(outcome.name, "mcp__srv__confirm")
			assert.equal(relay.received.length, 1)
			assert.equal(outcome.id, relay.received[0]?.id)
		} finally {
			await relay.close()
		}
	})

	await it("routes inline Checkfu tool calls through HTTP_PROXY with Basic auth and respects NO_PROXY", async () => {
		const proxiedRequests: Array<{
			url: string
			proxyAuth: string | undefined
			host: string | undefined
		}> = []
		const proxy = createServer(
			(request, response) =>
				void (async () => {
					proxiedRequests.push({
						url: request.url ?? "",
						proxyAuth: request.headers["proxy-authorization"],
						host: request.headers.host,
					})
					for await (const _chunk of request) {
						// Drain request body
					}
					response.writeHead(200, { "content-type": "application/json" })
					response.end(JSON.stringify({ kind: "result", text: "via-proxy", isError: false }))
				})(),
		)
		proxy.listen(0, "127.0.0.1")
		await once(proxy, "listening")
		const address = proxy.address()
		if (address === null || typeof address === "string") {
			throw new Error("Expected numeric proxy port")
		}
		const directRelay = await startMockRelay(() => ({
			kind: "result",
			text: "direct-no-proxy",
			isError: false,
		}))
		try {
			const proxyUrl = `http://sess_123:secret-token@127.0.0.1:${address.port}`
			const viaProxy = await executeInlineCheckfuTool(
				{ origin: "http://checkfu.internal", token: "relay-tok" },
				{ id: "call_proxy_1", name: "mcp__srv__echo", arguments: { text: "hi" } },
				new AbortController().signal,
				{ HTTP_PROXY: proxyUrl, NO_PROXY: "127.0.0.1,localhost" },
			)
			assert.deepEqual(viaProxy, { kind: "result", text: "via-proxy", isError: false })
			assert.equal(proxiedRequests.length, 1)
			assert.equal(proxiedRequests[0]?.url, "http://checkfu.internal/checkfu-tool")
			assert.equal(proxiedRequests[0]?.host, "checkfu.internal")
			assert.equal(
				proxiedRequests[0]?.proxyAuth,
				`Basic ${Buffer.from("sess_123:secret-token").toString("base64")}`,
			)

			const bypassed = await executeInlineCheckfuTool(
				{ origin: directRelay.origin, token: "relay-tok" },
				{ id: "call_direct_1", name: "mcp__srv__echo", arguments: {} },
				new AbortController().signal,
				{ HTTP_PROXY: proxyUrl, NO_PROXY: "127.0.0.1,localhost" },
			)
			assert.deepEqual(bypassed, { kind: "result", text: "direct-no-proxy", isError: false })
			assert.equal(proxiedRequests.length, 1)
			assert.equal(directRelay.received.length, 1)
		} finally {
			await directRelay.close()
			await new Promise<void>((resolve, reject) => {
				proxy.close((error) => (error ? reject(error) : resolve()))
				proxy.closeAllConnections()
			})
		}
	})
})
