import { expect, it, vi } from "vitest"
import { makeSessionMcp, vaultsOver } from "../src/Pi/PiMcpSession.ts"
import {
	MCP_CALL_TIMEOUT_MS,
	MCP_CREDENTIAL_ENDED,
	MCP_RELAY_TIMEOUT_MS,
} from "../src/Pi/PiMcpTypes.ts"

it("refuses a known tool name after credential archive until its original catalog expires", async () => {
	let access: "held" | "ended" = "held"
	let admittedTurn = 1
	let clock = 0
	const upstream: Array<string> = []
	const kv = new Map<string, string>()
	const binding = {
		name: "docs",
		url: "https://docs.example/mcp",
		credential_id: "cred_1",
		vault_id: "vlt_1",
	}
	const vaults = vaultsOver(
		() => ({
			toolAuthorization: async () => "original",
			mcpList: async () => {
				upstream.push("list")
				return {
					ok: true,
					tools: [{ name: "echo", description: "Echo text.", inputSchema: { type: "object" } }],
				}
			},
			mcpCall: async () => {
				upstream.push("call")
				return { ok: true, content: [], isError: false }
			},
			mcpCancel: async () => undefined,
			apiCall: async () => ({ ok: false, message: "Unexpected API call" }),
		}),
		"archived-session",
		async () => access,
	)
	const session = makeSessionMcp({
		kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
		now: () => clock,
		admittedTurn: () => admittedTurn,
		agentTools: () => [
			{
				type: "mcp_toolset",
				mcp_server_name: "docs",
				default_config: { permission_policy: { type: "always_allow" } },
			},
		],
		vaults,
	})
	const admit = async (turn: number) => {
		admittedTurn = turn
		expect(session.publish(turn, { servers: [binding], networking: null })).toBe(true)
		await session.discover(turn)
		return session.managedTools()
	}

	const [available] = await admit(1)
	expect(available?.publicName).toBe("echo")
	expect(await available?.execute({}, new AbortController().signal)).toMatchObject({ ok: true })
	access = "ended"
	clock = 1000
	const [revoked] = await admit(2)
	expect(revoked?.publicName).toBe("echo")
	expect(revoked?.authorization).toEqual(available?.authorization)
	expect(await revoked?.execute({}, new AbortController().signal)).toEqual({
		ok: false,
		kind: "authentication",
		message: MCP_CREDENTIAL_ENDED,
	})
	clock = 300_000
	expect(await admit(3)).toEqual([])
	expect(session.extensions().at(0)?.namespace?.description).toContain(MCP_CREDENTIAL_ENDED)
	expect(upstream).toEqual(["list", "call"])
})

it("distinguishes a lost Vault receipt from refusal before dispatch", async () => {
	let access: "held" | "ended" = "ended"
	let dispatched = 0
	const outcome = vaultsOver(
		() => ({
			mcpList: async () => ({ ok: true }),
			mcpCall: async () => {
				dispatched++
				throw new Error("private transport detail")
			},
			mcpCancel: async () => undefined,
			apiCall: async () => ({ ok: false, message: "Unexpected API call" }),
		}),
		"session",
		async () => access,
	)
	const url = "https://docs.example/mcp"
	const tool = { name: "echo", description: "Echo text.", inputSchema: { type: "object" } }
	await expect(outcome.call("vlt_1", "cred_1", url, tool, {}, undefined)).resolves.toEqual({
		ok: false,
		kind: "authentication",
		message: MCP_CREDENTIAL_ENDED,
	})
	await expect(outcome.list("vlt_1", "cred_1", url, 1000, undefined)).resolves.toEqual({
		ok: false,
		kind: "authentication",
		message: MCP_CREDENTIAL_ENDED,
		credentialEnded: true,
	})
	expect(dispatched).toBe(0)

	access = "held"
	await expect(outcome.call("vlt_1", "cred_1", url, tool, {}, undefined)).resolves.toEqual({
		ok: false,
		kind: "connection",
		message: "The MCP server's answer could not be returned.",
		unconfirmed: true,
	})
	expect(dispatched).toBe(1)
})

it("gives a relayed call a few seconds past the Connection's own deadline", async () => {
	vi.useFakeTimers()
	try {
		let cancelled = 0
		const vaults = vaultsOver(
			() => ({
				mcpList: async () => ({ ok: true }),
				mcpCall: () => new Promise(() => undefined),
				mcpCancel: async () => {
					cancelled++
				},
				apiCall: async () => ({ ok: false, message: "Unexpected API call" }),
			}),
			"session",
			async () => "held",
		)
		const tool = { name: "echo", description: "Echo text.", inputSchema: { type: "object" } }
		let settled: unknown
		void vaults
			.call("vlt_1", "cred_1", "https://docs.example/mcp", tool, {}, undefined)
			.then((outcome) => {
				settled = outcome
			})
		await vi.advanceTimersByTimeAsync(MCP_CALL_TIMEOUT_MS)
		expect(settled).toBeUndefined()
		await vi.advanceTimersByTimeAsync(MCP_RELAY_TIMEOUT_MS - MCP_CALL_TIMEOUT_MS)
		expect(settled).toEqual({
			ok: false,
			kind: "connection",
			message: "The MCP server did not answer within 300 seconds.",
			unconfirmed: true,
		})
		expect(cancelled).toBe(1)
	} finally {
		vi.useRealTimers()
	}
})
