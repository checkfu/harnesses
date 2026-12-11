import { describe, expect, it } from "vitest"
import {
	CHECKFU_HOST_CONVENTIONS,
	createStandaloneHostPolicy,
	mcpToolNameFor,
	noopModelUsageRecorder,
	parseMcpToolName,
	resolveHostConventions,
} from "../src/Host/Policy.ts"
import {
	NATIVE_CONTROL_TOKEN_ENV,
	NATIVE_HARNESS_PORT,
	NATIVE_RELAY_ORIGIN,
} from "../src/Protocol/NativeControl.ts"

describe("HostPolicy and HostConventions (#210)", () => {
	it("preserves Checkfu legacy control and MCP names by default", () => {
		const defaults = resolveHostConventions()
		expect(defaults).toBe(CHECKFU_HOST_CONVENTIONS)
		expect(defaults.controlTokenEnv).toBe(NATIVE_CONTROL_TOKEN_ENV)
		expect(defaults.relayOrigin).toBe(NATIVE_RELAY_ORIGIN)
		expect(defaults.harnessPort).toBe(NATIVE_HARNESS_PORT)
		expect(defaults.mcpServerName).toBe("checkfu")
		expect(defaults.mcpToolPrefix).toBe("mcp__checkfu__")
		expect(defaults.managedApiKeySentinel).toBe("checkfu-managed")
		expect(defaults.headers).toEqual({
			failure: "x-checkfu-native-failure",
			stepReceipt: "x-checkfu-native-step-receipt",
			stepId: "x-checkfu-native-step-id",
			reattach: "x-checkfu-native-reattach",
			antigravityLazyTools: "x-checkfu-native-antigravity-lazy-tools",
		})
	})

	it("supports host-configurable control and MCP conventions without mutating Checkfu defaults", () => {
		const custom = resolveHostConventions({
			controlTokenEnv: "ACME_CONTROL_TOKEN",
			relayOrigin: "http://acme-relay.internal/ignored-path",
			harnessPort: 9090,
			mcpServerName: "acme",
			managedApiKeySentinel: "acme-managed",
			headers: {
				stepId: "x-acme-step-id",
				reattach: "x-acme-reattach",
			},
		})
		expect(custom.controlTokenEnv).toBe("ACME_CONTROL_TOKEN")
		expect(custom.relayOrigin).toBe("http://acme-relay.internal")
		expect(custom.harnessPort).toBe(9090)
		expect(custom.mcpServerName).toBe("acme")
		expect(custom.mcpToolPrefix).toBe("mcp__acme__")
		expect(custom.managedApiKeySentinel).toBe("acme-managed")
		expect(custom.headers.stepId).toBe("x-acme-step-id")
		expect(custom.headers.reattach).toBe("x-acme-reattach")
		expect(custom.headers.failure).toBe(CHECKFU_HOST_CONVENTIONS.headers.failure)

		expect(mcpToolNameFor(custom, "search")).toBe("mcp__acme__search")
		expect(parseMcpToolName(custom, "mcp__acme__search")).toBe("search")
		expect(parseMcpToolName(custom, "mcp__checkfu__search")).toBeUndefined()
		expect(parseMcpToolName(CHECKFU_HOST_CONVENTIONS, "mcp__checkfu__search")).toBe("search")
	})

	it("rejects empty convention names and out-of-range ports", () => {
		expect(() => resolveHostConventions({ mcpServerName: "   " })).toThrow(RangeError)
		expect(() => resolveHostConventions({ harnessPort: 0 })).toThrow(RangeError)
		expect(() => resolveHostConventions({ harnessPort: 70_000 })).toThrow(RangeError)
		expect(() => resolveHostConventions({ relayOrigin: "not-a-url" })).toThrow()
	})

	it("creates a standalone host policy with custom authorization, routing, and zero-billing defaults", async () => {
		const policy = createStandaloneHostPolicy({
			conventions: { mcpServerName: "outside" },
			authorizeTool: ({ name }) =>
				name === "delete_all"
					? { decision: "deny", reason: "Destructive tool blocked by host." }
					: name === "write"
						? "ask"
						: "allow",
			resolveModelRoute: ({ provider, modelId }) =>
				provider === "internal"
					? { provider: "openrouter", modelId: `anthropic/${modelId}`, baseUrl: "https://gw.test" }
					: undefined,
		})

		expect(policy.conventions.mcpToolPrefix).toBe("mcp__outside__")
		expect(policy.authorizeTool({ name: "read", arguments: {} })).toBe("allow")
		expect(policy.authorizeTool({ name: "write", arguments: {} })).toBe("ask")
		expect(policy.authorizeTool({ name: "delete_all", arguments: {} })).toEqual({
			decision: "deny",
			reason: "Destructive tool blocked by host.",
		})
		expect(
			policy.resolveModelRoute({
				harness: "deepseek",
				provider: "internal",
				modelId: "claude-sonnet-5.5",
			}),
		).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-sonnet-5.5",
			baseUrl: "https://gw.test",
		})
		expect(
			policy.resolveModelRoute({
				harness: "pi",
				provider: "openai",
				modelId: "gpt-5.4",
			}),
		).toEqual({ provider: "openai", modelId: "gpt-5.4" })

		const began = await noopModelUsageRecorder.begin({
			session_id: "sess_standalone",
			request_id: "req_standalone_1",
			turn: 1,
			provider: "openai",
			model: "gpt-5.4",
			pricing_json: "{}",
		})
		expect(began).toBeUndefined()
	})
})
