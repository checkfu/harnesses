import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
	AgentTools,
	EnvironmentNetworking,
	McpServerName,
	ModelRequestCost,
	ModelUsage,
	OpenApiBaseUrl,
	ProviderCredentialId,
	SessionId,
	addModelUsage,
} from "../src/Protocol/ProtocolSchemas.ts"

const rootUrl = new URL("..", import.meta.url)

describe("protocol decoupling and sandbox hardening", () => {
	it("does not depend on @checkfu/sdk or tarball SHA pins in package.json", () => {
		const pkg = JSON.parse(readFileSync(new URL("package.json", rootUrl), "utf8")) as {
			readonly dependencies?: Record<string, string>
			readonly devDependencies?: Record<string, string>
			readonly peerDependencies?: Record<string, string>
		}
		expect(pkg.dependencies?.["@checkfu/sdk"]).toBeUndefined()
		expect(pkg.devDependencies?.["@checkfu/sdk"]).toBeUndefined()
		expect(pkg.peerDependencies?.["@checkfu/sdk"]).toBeUndefined()
		for (const section of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
			for (const spec of Object.values(section ?? {})) {
				expect(spec).not.toMatch(/^(?:https?:|git\+|github:)|\.tar\.gz|\.tgz$/u)
			}
		}
	})

	it("hardens container/Sandbox.Dockerfile while keeping harness/agent UIDs intact", () => {
		const dockerfile = readFileSync(new URL("container/Sandbox.Dockerfile", rootUrl), "utf8")
		expect(dockerfile).toContain('Acquire::EnableSrvRecords "false";')
		expect(dockerfile).toContain("/etc/apt/apt.conf.d/99checkfu-no-srv")
		expect(dockerfile).toContain("python3 -m compileall -q /usr/lib/python3*")
		expect(dockerfile).toContain(
			"COPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d /uv /uvx /usr/local/bin/",
		)
		expect(dockerfile).toContain("github.com/cli/cli/releases/download/")
		expect(dockerfile).toContain("sha256sum --check --strict")
		expect(dockerfile).toContain("usermod --login harness --home /home/harness --move-home node")
		expect(dockerfile).toContain(
			"useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash agent",
		)
	})

	it("validates OpenApiBaseUrl against public HTTPS origins only", () => {
		const isBaseUrl = Schema.is(OpenApiBaseUrl)
		expect(isBaseUrl("https://api.example.com")).toBe(true)
		expect(isBaseUrl("https://api.example.com/v1")).toBe(true)
		expect(isBaseUrl("http://api.example.com")).toBe(false)
		expect(isBaseUrl("https://user:pass@api.example.com")).toBe(false)
		expect(isBaseUrl("https://api.example.com/v1?x=1")).toBe(false)
		expect(isBaseUrl("https://api.example.com/v1#frag")).toBe(false)
		expect(isBaseUrl("https://localhost")).toBe(false)
		expect(isBaseUrl("https://service.internal")).toBe(false)
		expect(isBaseUrl("https://127.0.0.1")).toBe(false)
		expect(isBaseUrl("https://10.0.0.1")).toBe(false)
		expect(isBaseUrl("https://169.254.169.254")).toBe(false)
		expect(isBaseUrl("https://100.64.0.1")).toBe(false)
		expect(isBaseUrl("https://[::1]")).toBe(false)
		expect(isBaseUrl("https://[::ffff:127.0.0.1]")).toBe(false)
		expect(isBaseUrl("https://singlelabel")).toBe(false)
	})

	it("sums ModelUsage including ephemeral cache breakdown", () => {
		const isUsage = Schema.is(ModelUsage)
		const left = {
			input_tokens: 10,
			output_tokens: 4,
			cache_read_input_tokens: 2,
			cache_creation_input_tokens: 5,
		}
		const right = {
			input_tokens: 3,
			output_tokens: 6,
			cache_creation_input_tokens: 7,
			cache_creation: {
				ephemeral_5m_input_tokens: 4,
				ephemeral_1h_input_tokens: 3,
			},
		}
		const total = addModelUsage(left, right)
		expect(isUsage(total)).toBe(true)
		expect(total).toEqual({
			input_tokens: 13,
			output_tokens: 10,
			cache_read_input_tokens: 2,
			cache_creation_input_tokens: 12,
			cache_creation: {
				ephemeral_5m_input_tokens: 9,
				ephemeral_1h_input_tokens: 3,
			},
		})
	})

	it("validates wire protocol identifiers, costs, networking, and toolsets", () => {
		expect(Schema.is(SessionId)("sess_01")).toBe(true)
		expect(Schema.is(SessionId)("..")).toBe(false)
		expect(Schema.is(SessionId)("a/b")).toBe(false)
		expect(Schema.is(ProviderCredentialId)("pcrd_0123456789abcdef0123456789abcdef")).toBe(true)
		expect(Schema.is(ProviderCredentialId)("pcrd_bad")).toBe(false)
		expect(Schema.is(McpServerName)("github_api-1")).toBe(true)
		expect(Schema.is(McpServerName)("_leading")).toBe(false)
		expect(Schema.is(ModelRequestCost)({ type: "provider_reported", micro_usd: 42 })).toBe(true)
		expect(Schema.is(ModelRequestCost)({ type: "unknown", micro_usd: null })).toBe(true)
		expect(Schema.is(ModelRequestCost)({ type: "cancelled_before_dispatch", micro_usd: 0 })).toBe(
			true,
		)
		expect(Schema.is(EnvironmentNetworking)({ type: "unrestricted" })).toBe(true)
		expect(
			Schema.is(AgentTools)([
				{ type: "mcp_toolset", mcp_server_name: "docs" },
				{
					type: "custom",
					name: "lookup",
					description: "Look up an item.",
					input_schema: { type: "object" },
				},
			]),
		).toBe(true)
	})
})
