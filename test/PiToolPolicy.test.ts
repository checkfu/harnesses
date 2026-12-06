import { describe, expect, it } from "vitest"
import { gateDecision, mcpPermission } from "../src/Pi/PiActions.ts"

const asks = (name: string) =>
	name === "mcp__docs__deploy"
		? { server: "docs", tool: "deploy", permission: "ask" as const }
		: name === "mcp__docs__search"
			? { server: "docs", tool: "search", permission: "allow" as const }
			: undefined

describe("the gate before a tool runs", () => {
	it("asks for a direct call to a tool that asks, and runs everything else", () => {
		expect(gateDecision({ name: "mcp__docs__deploy" }, asks)).toEqual({
			kind: "ask",
			server: "docs",
			tool: "deploy",
		})
		expect(gateDecision({ name: "mcp__docs__search" }, asks)).toEqual({ kind: "run" })
		expect(gateDecision({ name: "read" }, asks)).toEqual({ kind: "run" })
	})

	it("refuses approval when an automation session refuses approvals, and runs the rest", () => {
		const refusing = { custom_tools: "wait", approvals: "refuse" } as const
		expect(gateDecision({ name: "mcp__docs__deploy" }, asks, refusing)).toMatchObject({
			kind: "refuse",
			message: expect.stringContaining("started by an automation"),
		})
		expect(gateDecision({ name: "mcp__docs__search" }, asks, refusing)).toEqual({ kind: "run" })
	})

	it("asks when an automation session waits for approvals, but refuses a script's call", () => {
		const waiting = { custom_tools: "refuse", approvals: "wait" } as const
		expect(gateDecision({ name: "mcp__docs__deploy" }, asks, waiting)).toEqual({
			kind: "ask",
			server: "docs",
			tool: "deploy",
		})
		const scripted = gateDecision(
			{ name: "mcp__docs__deploy", parent: { taskId: 7 as never, callId: "c1" } },
			asks,
			waiting,
		)
		expect(scripted.kind === "refuse" ? scripted.message : "").toContain(
			"which a script cannot wait for",
		)
	})

	it("refuses a script's call to a tool that asks, telling the model to call it directly", () => {
		const decision = gateDecision(
			{ name: "mcp__docs__deploy", parent: { taskId: 7 as never, callId: "c1" } },
			asks,
		)
		expect(decision.kind).toBe("refuse")
		expect(decision.kind === "refuse" ? decision.message : "").toContain(
			"Call mcp__docs__deploy directly as its own tool call and it will ask the user for approval.",
		)
		expect(
			gateDecision(
				{ name: "mcp__docs__search", parent: { taskId: 7 as never, callId: "c1" } },
				asks,
			),
		).toEqual({ kind: "run" })
	})

	it("refuses a call whose tool name the pause could not publish, before it parks", () => {
		const long = "x".repeat(257)
		const toolOf = () => ({ server: "docs", tool: long, permission: "ask" as const })
		const decision = gateDecision({ name: "mcp__docs__alias" }, toolOf)
		expect(decision.kind).toBe("refuse")
		expect(decision.kind === "refuse" ? decision.message : "").toContain("name too long")
		expect(
			gateDecision({ name: "mcp__docs__alias" }, () => ({
				server: "docs",
				tool: "x".repeat(256),
				permission: "ask" as const,
			})).kind,
		).toBe("ask")
	})
})

describe("an MCP tool's permission", () => {
	const tool = { name: "search", annotations: { readOnlyHint: true } }
	it("asks for all tools by default, including tools marked as read-only", () => {
		expect(mcpPermission([], "docs", tool)).toBe("ask")
		expect(mcpPermission([], "docs", { name: "deploy" })).toBe("ask")
		const toolset = {
			type: "mcp_toolset" as const,
			mcp_server_name: "docs",
			default_config: { permission_policy: { type: "always_allow" as const } },
			configs: [{ name: "search", permission_policy: { type: "always_ask" as const } }],
		}
		expect(mcpPermission([toolset], "docs", tool)).toBe("ask")
		expect(mcpPermission([toolset], "docs", { name: "deploy" })).toBe("allow")
		expect(mcpPermission([toolset], "other", { name: "deploy" })).toBe("ask")
	})
})

describe("a toolset that only sets a default", () => {
	it("asks for every tool when the default policy is always_ask and no tool is named", () => {
		const policy = { permission_policy: { type: "always_ask" as const } }
		expect(
			mcpPermission(
				[{ type: "mcp_toolset", mcp_server_name: "docs", default_config: policy }],
				"docs",
				{ name: "deploy" },
			),
		).toBe("ask")
		expect(
			mcpPermission(
				[
					{
						type: "openapi_toolset",
						name: "billing",
						base_url: "https://billing.example",
						operations: [],
						default_config: policy,
					},
				],
				"billing",
				{ name: "refund" },
			),
		).toBe("ask")
	})

	it("asks for a tool a named config enables under a disabled default", () => {
		const toolset = {
			type: "mcp_toolset" as const,
			mcp_server_name: "docs",
			default_config: { enabled: false },
			configs: [{ name: "deploy", enabled: true }],
		}
		expect(mcpPermission([toolset], "docs", { name: "deploy" })).toBe("ask")
		expect(mcpPermission([toolset], "docs", { name: "search" })).toBeNull()
	})
})
