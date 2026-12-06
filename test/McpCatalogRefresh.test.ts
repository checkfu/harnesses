import { expect, it } from "vitest"
import { MCP_AUTHENTICATION_FAILED, MCP_CONNECTION_FAILED } from "../src/Harness/TurnContract.ts"
import { makeSessionMcp, vaultsOver } from "../src/Pi/PiMcpSession.ts"
import { MCP_CREDENTIAL_ENDED } from "../src/Pi/PiMcpTypes.ts"
import type { McpListOutcome, McpToolDescriptor } from "../src/Pi/PiMcpTypes.ts"

type SessionMcp = ReturnType<typeof makeSessionMcp>

const allowMcp = (mcp_server_name: string) =>
	({
		type: "mcp_toolset",
		mcp_server_name,
		default_config: { permission_policy: { type: "always_allow" } },
	}) as const

const URL_ = "https://docs.mcp.example/mcp"

const echo: McpToolDescriptor = {
	name: "echo",
	description: "Echo a text back.",
	inputSchema: { type: "object", properties: { text: { type: "string" } } },
}

const turn = (servers: Parameters<SessionMcp["publish"]>[1]["servers"]) => ({
	servers,
	networking: null,
})

const prepare = async (mcp: SessionMcp, brought: ReturnType<typeof turn>, number: number) => {
	expect(mcp.publish(number, brought)).toBe(true)
	await mcp.discover(number)
}

const failedDiscovery = (
	durationMs: number,
	message: string,
	list?: (attempt: number, signal: AbortSignal | undefined) => Promise<McpListOutcome>,
	listTimeoutMs?: number,
) => {
	const kv = new Map<string, string>()
	const time = { now: 0, attempts: 0 }
	let turnNumber = 1
	const mcp = makeSessionMcp({
		kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
		vaults: {
			api: async () => ({ ok: false, message: "unexpected API call" }),
			list: async (_vault, _credential, _url, _limit, signal) => {
				time.attempts += 1
				time.now += durationMs
				return list === undefined ? { ok: false, kind: "connection", message } : list(time.attempts, signal)
			},
			call: async () => {
				throw new Error("unexpected tool call")
			},
		},
		admittedTurn: () => turnNumber,
		agentTools: () => [],
		now: () => time.now,
		...(listTimeoutMs === undefined ? {} : { listTimeoutMs }),
	})
	const brought = turn([{ name: "docs", url: URL_, credential_id: "cred_1", vault_id: "vlt_1" }])
	return {
		mcp,
		time,
		discover: (number: number) => {
			turnNumber = number
			return prepare(mcp, brought, number)
		},
	}
}

it("refreshes tool descriptors on the first eligible new turn, including an empty catalog", async () => {
	const stored = new Map<string, string>()
	const binding = { name: "docs", url: URL_, credential_id: "cred_1", vault_id: "vlt_1" }
	let currentTurn = 1
	let clock = 0
	let attempts = 0
	let outcome: McpListOutcome = { ok: true, tools: [echo] }
	const called: Array<string> = []
	const open = () =>
		makeSessionMcp({
			kv: { get: (key) => stored.get(key), put: (key, value) => stored.set(key, value) },
			now: () => clock,
			admittedTurn: () => currentTurn,
			agentTools: () => [allowMcp("docs")],
			vaults: {
				api: async () => ({ ok: false, message: "unexpected API call" }),
				list: async () => {
					attempts++
					return outcome
				},
				call: async (_vault, _credential, _url, tool) => {
					called.push(tool.name)
					return { ok: true, content: [], isError: false }
				},
			},
		})
	let mcp = open()
	const admit = (number: number, credential = binding.credential_id) => {
		currentTurn = number
		return prepare(mcp, turn([{ ...binding, credential_id: credential }]), number)
	}
	const offered = () => mcp.extensions().flatMap((extension) => extension.tools ?? [])
	await admit(1)
	expect(offered().map((tool) => tool.name)).toEqual(["mcp__docs__echo", "tool_search"])
	outcome = {
		ok: true,
		tools: [
			{
				...echo,
				name: "changed",
				inputSchema: { type: "object", properties: { count: { type: "number" } } },
			},
		],
	}
	clock = 299_999
	await admit(2)
	mcp = open()
	clock++
	await admit(2)
	expect([attempts, offered()[0]?.name]).toEqual([1, "mcp__docs__echo"])
	await admit(3)
	const tools = offered()
	expect(tools.map((tool) => tool.name)).toEqual(["mcp__docs__changed", "tool_search"])
	expect(tools[0]?.parameters).toMatchObject({ properties: { count: { type: "number" } } })
	await tools[0]!.execute({ count: 1 }, {} as never, {} as never)
	expect(called).toEqual(["changed"])
	expect(attempts).toBe(2)
	outcome = { ok: true, tools: [] }
	clock += 300_000
	await admit(4)
	expect(offered().map((tool) => tool.name)).toEqual(["tool_search"])
	outcome = { ok: true, tools: [echo] }
	clock += 300_000
	await admit(5)
	expect(offered()[0]?.name).toBe("mcp__docs__echo")
	outcome = { ok: false, kind: "authentication", message: MCP_CREDENTIAL_ENDED }
	await admit(6, "cred_rotated")
	expect(offered().map((tool) => tool.name)).toEqual(["tool_search"])
	expect(mcp.extensions()[0]?.namespace?.description).toContain(MCP_CREDENTIAL_ENDED)
	outcome = { ok: false, kind: "connection", tooLarge: true, message: "oversized" }
	await admit(7, "cred_rotated")
	expect(mcp.extensions()[0]?.namespace?.description).toContain("more than")
	expect(offered().map((tool) => tool.name)).toEqual(["tool_search"])
	outcome = { ok: true, tools: [echo] }
	const attemptsAfterRefusal = attempts
	clock += 299_999
	await admit(8, "cred_rotated")
	clock++
	await admit(8, "cred_rotated")
	expect(attempts).toBe(attemptsAfterRefusal)
	expect(offered().map((tool) => tool.name)).toEqual(["tool_search"])
	await admit(9, "cred_rotated")
	expect(attempts).toBe(attemptsAfterRefusal + 1)
	expect(offered()[0]?.name).toBe("mcp__docs__echo")
})

it("refreshes a cached catalog only after its bound authorization changes", async () => {
	const kv = new Map<string, string>()
	let admittedTurn = 1
	let generation = "original"
	const requests: Array<string | undefined> = []
	const binding = { name: "docs", url: URL_, credential_id: "cred_1", vault_id: "vlt_1" }
	const mcp = makeSessionMcp({
		kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
		now: () => 0,
		admittedTurn: () => admittedTurn,
		agentTools: () => [],
		vaults: {
			authorization: async () => generation,
			list: async (_vault, _credential, _url, _limit, _signal, expected) => {
				requests.push(expected)
				return { ok: true, tools: [{ ...echo, name: generation }] }
			},
			call: async () => ({ ok: false, kind: "connection", message: "Unexpected tool call" }),
			api: async () => ({ ok: false, message: "Unexpected API call" }),
		},
	})
	const admit = async (number: number) => {
		admittedTurn = number
		await prepare(mcp, turn([binding]), number)
		return mcp
			.managedTools()
			.map(({ publicName, authorization }) => [publicName, authorization?.generation])
	}
	expect(await admit(1)).toEqual([["original", "original"]])
	expect(await admit(2)).toEqual([["original", "original"]])
	expect(requests).toEqual(["original"])
	generation = "replacement"
	expect(await admit(3)).toEqual([["replacement", "replacement"]])
	expect(requests).toEqual(["original", "replacement"])
})

it("bounds the listing failure shown in a tool namespace", async () => {
	const { mcp, discover } = failedDiscovery(0, "Credential was refused: " + "x".repeat(5000))
	await discover(1)
	const description = mcp.extensions().at(0)?.namespace?.description ?? ""
	expect(description).toContain("its tools could not be listed (Credential was refused:")
	expect(description.length).toBeLessThan(600)
})

it("waits five minutes after a slow listing fails before asking again", async () => {
	const { mcp, time, discover } = failedDiscovery(6000, "The server could not be reached.")
	await discover(1)
	time.now += 10_000
	expect(mcp.undiscovered()).toBe(false)
	await discover(2)
	expect(time.attempts).toBe(1)
	time.now += 289_999
	expect(mcp.undiscovered()).toBe(false)
	time.now += 1
	await discover(2)
	expect(time.attempts).toBe(1)
	await discover(3)
	expect(time.attempts).toBe(2)
})

it("retries a fast listing failure on the next turn", async () => {
	const { mcp, time, discover } = failedDiscovery(0, "The server could not be reached.")
	await discover(1)
	expect(mcp.undiscovered()).toBe(false)
	await discover(1)
	expect(time.attempts).toBe(1)
	await discover(2)
	expect(time.attempts).toBe(2)
})

it("stops waiting and signals cancellation when a vault listing does not settle", async () => {
	const held = Promise.withResolvers<McpListOutcome>()
	let deadline: AbortSignal | undefined
	const { mcp, discover } = failedDiscovery(
		0,
		"",
		async (_attempt, signal) => {
			deadline = signal
			return held.promise
		},
		100,
	)
	try {
		await discover(1)
		expect(deadline?.aborted).toBe(true)
		expect(mcp.extensions().at(0)?.namespace?.description).toContain("within 0.1 seconds")
	} finally {
		held.resolve({ ok: false, kind: "connection", message: "Too late" })
	}
})

it("ignores a slow listing failure from a superseded turn", async () => {
	const old = Promise.withResolvers<McpListOutcome>()
	const { mcp, time, discover } = failedDiscovery(0, "", async (attempt) =>
		attempt === 1 ? old.promise : { ok: false, kind: "connection", message: "Failed quickly" },
	)
	const first = discover(1)
	time.now += 6000
	await discover(2)
	old.resolve({ ok: false, kind: "connection", message: "Failed slowly" })
	await first
	expect(time.attempts).toBe(2)
	expect(mcp.undiscovered()).toBe(false)
	expect(mcp.extensions().at(0)?.namespace?.description).toContain("Failed quickly")
	await discover(3)
	expect(time.attempts).toBe(3)
})

it("lets a cancelled admission leave an overlapping catalog request", async () => {
	const reply = Promise.withResolvers<McpListOutcome>()
	const { mcp, discover, time } = failedDiscovery(0, "", async () => reply.promise)
	const first = discover(1)
	const cancelled = new AbortController()
	const duplicate = mcp.discover(1, cancelled.signal)
	cancelled.abort()
	try {
		await duplicate
		expect(time.attempts).toBe(1)
	} finally {
		reply.resolve({ ok: true, tools: [echo] })
		await first
	}
	expect(mcp.extensions()[0]?.tools?.[0]?.name).toBe("mcp__docs__echo")
})

it("shares an overlapping listing and keeps the slow failure cooldown", async () => {
	const first = Promise.withResolvers<McpListOutcome>()
	const { mcp, time, discover } = failedDiscovery(0, "", async () => first.promise)
	const slow = discover(1)
	time.now += 6000
	const fast = discover(1)
	first.resolve({ ok: false, kind: "connection", message: "Failed slowly" })
	await slow
	await fast
	expect(time.attempts).toBe(1)
	expect(mcp.undiscovered()).toBe(false)
	expect(mcp.extensions().at(0)?.namespace?.description).toContain("Failed slowly")
})

it("shows why a connection is unavailable and reports each attempted listing once", async () => {
	const { mcp, time, discover } = failedDiscovery(0, "The server could not be reached.")
	await discover(1)
	const { connections } = mcp.managedCatalog()
	expect(connections).toEqual([
		{
			name: "docs",
			status: "unavailable",
			reason: "its tools could not be listed (The server could not be reached.)",
			error_type: MCP_CONNECTION_FAILED,
		},
	])
	const search = mcp
		.extensions()
		.flatMap((extension) => extension.tools ?? [])
		.find((tool) => tool.name === "tool_search")
	const result = await search?.execute({ query: "docs" }, {
		agent: async () => ({ deferred: [] }),
	} as never, {} as never)
	expect(JSON.stringify(result)).toContain("its tools could not be listed")
	expect(mcp.mcpErrors(1)).toEqual([
		{
			mcp_server_name: "docs",
			type: MCP_CONNECTION_FAILED,
			message: "The server could not be reached.",
			attempt: 0,
		},
	])
	time.now += 6000
	await discover(2)
	expect(mcp.mcpErrors(2)).toHaveLength(1)
	expect(mcp.mcpErrors(1)).toEqual([])
})

it("reports no error for a failure cached within its back-off, and one after it", async () => {
	const { mcp, time, discover } = failedDiscovery(6000, "The server could not be reached.")
	await discover(1)
	expect(mcp.mcpErrors(1)).toEqual([
		expect.objectContaining({ mcp_server_name: "docs", attempt: 6000 }),
	])
	await discover(2)
	expect(time.attempts).toBe(1)
	expect(mcp.mcpErrors(2)).toEqual([])
	time.now += 300_000
	await discover(3)
	expect(time.attempts).toBe(2)
	expect(mcp.mcpErrors(3)).toEqual([
		expect.objectContaining({ mcp_server_name: "docs", attempt: 312_000 }),
	])
})

it("reports a refused credential as an authentication failure", async () => {
	const kv = new Map<string, string>()
	const mcp = makeSessionMcp({
		kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
		vaults: vaultsOver(
			() => {
				throw new Error("The Vault must not be asked.")
			},
			"session",
			async () => "ended",
		),
		admittedTurn: () => 1,
		agentTools: () => [],
		now: () => 5,
	})
	await prepare(
		mcp,
		turn([{ name: "docs", url: URL_, credential_id: "cred_1", vault_id: "vlt_1" }]),
		1,
	)
	expect(mcp.managedCatalog().connections).toEqual([
		expect.objectContaining({ status: "unavailable", error_type: MCP_AUTHENTICATION_FAILED }),
	])
	expect(mcp.mcpErrors(1)).toEqual([
		{
			mcp_server_name: "docs",
			type: MCP_AUTHENTICATION_FAILED,
			message: MCP_CREDENTIAL_ENDED,
			attempt: 5,
		},
	])
})
