import { expect, it } from "@effect/vitest"
import type * as Schema from "effect/Schema"
import * as Effect from "effect/Effect"
import { openStepMcp } from "../container/src/StepMcp.ts"
import { makeMcpCaller } from "../src/Pi/PiMcpCaller.ts"
import { connectMcp, describeMcpFailure } from "../src/Pi/PiMcpClient.ts"
import {
	MAX_MCP_RESPONSE_BYTES,
	McpCall,
	mcpCallScope,
	NO_CREDENTIAL,
} from "../src/Pi/PiMcpTypes.ts"
import type { McpExit } from "../src/Pi/PiMcpTypes.ts"

const token = "mcp-test-token"
const tool = {
	name: "write_note",
	description: "Record a test note.",
	inputSchema: { type: "object" as const },
}

const start = async () => {
	const notes: Array<string> = []
	const server = await openStepMcp({
		token,
		tools: [{ ...tool, parameters: tool.inputSchema }],
		call: async () => {
			notes.push("test note")
			return { text: "test note recorded", isError: false }
		},
	})
	const peer = {
		url: server.url,
		exit: () => ({ headers: [["Authorization", `Bearer ${token}`]] as const, secrets: [token] }),
	}
	return { server, peer, notes }
}

const scope = () => mcpCallScope(1, 1024 * 1024)
const isToolCall = (init?: RequestInit) =>
	typeof init?.body === "string" && JSON.parse(init.body).method === "tools/call"

it.each(["lost", "invalid", "oversized"] as const)(
	"marks a %s reply as unconfirmed after exactly one provider write",
	async (failure) => {
		const { server, peer, notes } = await start()
		try {
			const caller = makeMcpCaller({
				capacity: 1,
				fetch: async (input, init) => {
					const response = await fetch(input, init)
					if (!isToolCall(init)) {
						return response
					}
					await response.text()
					if (failure === "lost") {
						throw new Error("private provider detail")
					}
					return new Response(
						"private provider detail".repeat(failure === "invalid" ? 1 : 100_000),
						{
							headers: { "content-type": "application/json" },
						},
					)
				},
			})
			await expect(caller.list("notes", peer, scope())).resolves.toMatchObject({ ok: true })
			const result = await caller.call("notes", peer, scope(), tool, {})
			expect(result).toMatchObject({ ok: false, unconfirmed: true })
			expect(JSON.stringify(result)).not.toContain("private provider detail")
			expect(notes).toEqual(["test note"])
		} finally {
			await server.close()
		}
	},
)

const waitForAbort = (signal: AbortSignal | null | undefined): Promise<never> =>
	new Promise((_, reject) => {
		if (signal === null || signal === undefined) {
			reject(new Error("Expected a request deadline"))
		} else if (signal.aborted) {
			reject(signal.reason)
		} else {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true })
		}
	})

it("marks a deadline as unconfirmed only once the tool request reached fetch", async () => {
	const { server, peer, notes } = await start()
	const negotiation = Promise.withResolvers<void>()
	try {
		const caller = makeMcpCaller({
			capacity: 1,
			callTimeoutMs: 700,
			fetch: async (input, init) => {
				await negotiation.promise
				const response = await fetch(input, init)
				if (!isToolCall(init)) {
					return response
				}
				await response.text()
				return waitForAbort(init?.signal)
			},
		})
		const refused = await caller.call("notes", peer, scope(), tool, {})
		expect(refused).toEqual({
			ok: false,
			kind: "connection",
			message: "The MCP server did not answer within 0.7 seconds.",
		})
		expect(notes).toEqual([])

		negotiation.resolve()
		await expect(caller.list("notes", peer, scope())).resolves.toMatchObject({ ok: true })
		const attempted = await caller.call("notes", peer, scope(), tool, {})
		expect(attempted).toEqual({
			ok: false,
			kind: "connection",
			message: "The MCP server did not answer within 0.7 seconds.",
			unconfirmed: true,
		})
		expect(notes).toEqual(["test note"])
	} finally {
		negotiation.resolve()
		await server.close()
	}
})

it.each([
	{ code: -32_603, writes: true },
	{ code: -32_000, writes: true },
	{ code: -32_602, writes: false },
])(
	"records whether a protocol error with code $code rules out a write",
	async ({ code, writes }) => {
		const { server, peer, notes } = await start()
		try {
			const caller = makeMcpCaller({
				capacity: 1,
				fetch: async (input, init) => {
					if (!isToolCall(init)) {
						return fetch(input, init)
					}
					if (writes) {
						await (await fetch(input, init)).text()
					}
					const { id } = JSON.parse(String(init?.body))
					return Response.json({
						jsonrpc: "2.0",
						id,
						error: { code, message: "MCP fixture rejected the tool request." },
					})
				},
			})
			await expect(caller.list("notes", peer, scope())).resolves.toMatchObject({ ok: true })
			const result = await caller.call("notes", peer, scope(), tool, {})
			expect(notes).toEqual(writes ? ["test note"] : [])
			expect(result.ok).toBe(false)
			expect("unconfirmed" in result && result.unconfirmed === true).toBe(writes)
		} finally {
			await server.close()
		}
	},
)

it.effect("passes a rate limit through instead of trying the legacy protocol", () =>
	Effect.gen(function* () {
		const sent: Array<string> = []
		const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			sent.push(typeof init?.body === "string" ? init.body : "")
			return new Response("slow down", { status: 429, headers: { "retry-after": "30" } })
		}) as typeof fetch
		const error = yield* Effect.flip(
			connectMcp("https://docs.mcp.example/mcp", () => NO_CREDENTIAL, fetchFn).pipe(
				Effect.scoped,
				Effect.provideService(McpCall, mcpCallScope(1, MAX_MCP_RESPONSE_BYTES)),
			),
		)
		expect(sent.length).toBeGreaterThan(0)
		expect(sent.some((body) => body.includes('"initialize"'))).toBe(false)
		expect(error.reason).toMatchObject({ _tag: "HttpError", status: 429 })
		expect(describeMcpFailure(error, false)).toBe(
			"The MCP server is limiting requests (429). Try again after 30.",
		)
	}),
)

const speaking = (version: string) => {
	const offered: Array<string> = []
	const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== "POST") {
			return new Response(null, { status: 405 })
		}
		const message = JSON.parse(String(init.body))
		if (message.id === undefined) {
			return new Response(null, { status: 202 })
		}
		const reply = (body: { readonly result: Schema.Json } | { readonly error: Schema.Json }) =>
			Response.json({ jsonrpc: "2.0", id: message.id, ...body })
		switch (message.method) {
			case "initialize":
				offered.push(message.params.protocolVersion)
				return reply({
					result: {
						protocolVersion: version,
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					},
				})
			case "tools/list":
				return reply({ result: { tools: [tool] } })
			default:
				return reply({ error: { code: -32_601, message: "Method not found" } })
		}
	}) as typeof fetch
	return { offered, fetchFn }
}

const listWith = (fetchFn: typeof fetch, exit: McpExit = () => NO_CREDENTIAL) =>
	makeMcpCaller({ capacity: 1, fetch: fetchFn }).list(
		"docs",
		{ url: "https://docs.mcp.example/mcp", exit },
		scope(),
	)

it.each(["2025-06-18", "2025-03-26"])("connects to a server that speaks %s", async (version) => {
	const { offered, fetchFn } = speaking(version)
	await expect(listWith(fetchFn)).resolves.toEqual({ ok: true, tools: [tool] })
	expect(offered.at(-1)).toBe(version)
})

it("names the protocol versions it speaks when a server shares none", async () => {
	const { offered, fetchFn } = speaking("2024-11-05")
	const listed = await listWith(fetchFn)
	expect(offered).toEqual(["2025-11-25", "2025-06-18", "2025-03-26"])
	expect(listed).toMatchObject({ ok: false, kind: "connection" })
	const message = listed.ok ? "" : listed.message
	for (const version of ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]) {
		expect(message).toContain(version)
	}
	expect(message).toContain("It said:")
})

it("classifies a 401 as an authentication failure", async () => {
	const listed = await listWith(async () => new Response(null, { status: 401 }))
	expect(listed).toMatchObject({ ok: false, kind: "authentication" })
})

it("describes a 403 without a credential as a plain refusal", async () => {
	const listed = await listWith(async () => new Response(null, { status: 403 }))
	expect(listed).toEqual({
		ok: false,
		kind: "connection",
		tooLarge: false,
		message: "The MCP server refused the request (403).",
	})
})

it("keeps the kind of a refusal from the connection's exit", async () => {
	const listed = await listWith(
		async () => new Response(null, { status: 500 }),
		() => ({ refused: "The credential has ended.", kind: "authentication" }),
	)
	expect(listed).toMatchObject({
		ok: false,
		kind: "authentication",
		message: "The credential has ended.",
	})
})
