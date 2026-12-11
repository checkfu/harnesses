import { describe, expect, it } from "@effect/vitest"
import {
	chatGatewayEffortFormat,
	chatGatewayOutputLimitField,
	harnessCapabilities,
} from "../src/Harness/Capabilities.ts"
import { resolveCustomHarnessCapabilities } from "../src/Protocol/CustomHarness.ts"
import {
	ACTIVE_HARNESS_IDS,
	HARNESS_IDS,
	PARKED_HARNESS_IDS,
	isActiveAgentHarness,
	isParkedAgentHarness,
} from "../src/Protocol/HarnessIds.ts"
import { MAX_MODEL_OUTPUT_TOKENS, MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/Limits.ts"

describe("harnessCapabilities", () => {
	it("declares complete capability entries for every registered harness", () => {
		expect(Object.keys(harnessCapabilities).sort()).toEqual([...HARNESS_IDS].sort())
		for (const harness of HARNESS_IDS) {
			const caps = harnessCapabilities[harness]
			expect(caps.subagents).toBe(true)
			expect(caps.native.subagents).toBe(harness === "pi")
			expect(caps.toolCallsPerTurn).toBe(MAX_TOOL_CALLS_PER_TURN)
			expect(caps.toolCallOverflow).toBe("fail-turn")
			expect(caps.parallelTools).not.toBe("unverified")
			expect(caps.crossTurnToolHistory).not.toBe("unverified")
			expect(["durable-object", "sandbox", "endpoint"]).toContain(caps.host)
			expect(["exact", "note"]).toContain(caps.detachedWait)
			if (harness === "custom") {
				expect(caps.host).toBe("endpoint")
				expect(caps.native.tools).toBe(false)
				expect(caps.stepReattach).toBe(false)
			} else {
				expect(caps.native.tools).toBe(true)
				expect(caps.crossTurnToolHistory).toBe(true)
				expect(caps.stepReattach).toBe(caps.host === "sandbox" ? true : "not-applicable")
				expect(caps.outputCap).toEqual({
					kind: "model",
					maximumTokens: MAX_MODEL_OUTPUT_TOKENS,
				})
			}
		}
	})

	it("parks antigravity and grok-build outside ACTIVE_HARNESS_IDS while retaining compatibility", () => {
		expect(ACTIVE_HARNESS_IDS).toEqual([
			"pi",
			"deepseek",
			"opencode",
			"custom",
			"codex",
			"claude-code",
		])
		expect(PARKED_HARNESS_IDS).toEqual(["antigravity", "grok-build"])
		expect([...ACTIVE_HARNESS_IDS, ...PARKED_HARNESS_IDS]).toEqual([...HARNESS_IDS])
		for (const harness of ACTIVE_HARNESS_IDS) {
			expect(isActiveAgentHarness(harness)).toBe(true)
			expect(isParkedAgentHarness(harness)).toBe(false)
			expect(harnessCapabilities[harness].status).toBe("active")
		}
		for (const harness of PARKED_HARNESS_IDS) {
			expect(isActiveAgentHarness(harness)).toBe(false)
			expect(isParkedAgentHarness(harness)).toBe(true)
			expect(harnessCapabilities[harness].status).toBe("parked")
		}
	})

	it("reports verified Epic 4 parallelTools and detachedWait capabilities honestly", () => {
		expect(harnessCapabilities.codex.parallelTools).toBe(true)
		expect(harnessCapabilities.codex.detachedWait).toBe("exact")
		expect(harnessCapabilities["claude-code"].parallelTools).toBe(true)
		expect(harnessCapabilities["claude-code"].detachedWait).toBe("exact")
		expect(harnessCapabilities.antigravity.parallelTools).toBe(false)
		expect(harnessCapabilities.antigravity.detachedWait).toBe("note")
		expect(harnessCapabilities["grok-build"].parallelTools).toBe(false)
		expect(harnessCapabilities["grok-build"].detachedWait).toBe("note")
	})

	it("classifies chat-gateway effort formats consistently", () => {
		expect(chatGatewayEffortFormat("openrouter", "https://openrouter.ai")).toBe("reasoning")
		expect(chatGatewayEffortFormat("custom", "https://openrouter.ai")).toBe("reasoning")
		expect(chatGatewayEffortFormat("vercel-ai-gateway", "https://example.test")).toBe("reasoning")
		expect(chatGatewayEffortFormat("custom", "https://ai-gateway.vercel.sh")).toBe("reasoning")
		expect(
			chatGatewayEffortFormat("cloudflare-ai-gateway", "https://gateway.ai.cloudflare.com"),
		).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("cloudflare-workers-ai", "https://api.cloudflare.com")).toBe(
			"reasoning_effort",
		)
		expect(chatGatewayEffortFormat("openai", "https://api.openai.com")).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("custom", "https://api.openai.com")).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("xai", "https://api.x.ai")).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("custom", "https://api.x.ai")).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("google", "https://generativelanguage.googleapis.com")).toBe(
			"reasoning_effort",
		)
		expect(chatGatewayEffortFormat("google-gemini", "https://example.test")).toBe(
			"reasoning_effort",
		)
		expect(chatGatewayEffortFormat("custom", "https://generativelanguage.googleapis.com")).toBe(
			"reasoning_effort",
		)
		expect(chatGatewayEffortFormat("deepseek", "https://api.deepseek.com")).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("custom", "https://api.deepseek.com")).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("custom", "https://example.test")).toBeUndefined()
	})

	it("classifies chat-gateway output limit fields for routed, direct, and custom endpoints", () => {
		expect(chatGatewayOutputLimitField("openrouter", "https://openrouter.ai")).toBe(
			"max_completion_tokens",
		)
		expect(chatGatewayOutputLimitField("openai", "https://api.openai.com")).toBe(
			"max_completion_tokens",
		)
		expect(chatGatewayOutputLimitField("xai", "https://api.x.ai")).toBe("max_completion_tokens")
		expect(chatGatewayOutputLimitField("vercel-ai-gateway", "https://ai-gateway.vercel.sh")).toBe(
			"max_tokens",
		)
		expect(
			chatGatewayOutputLimitField("cloudflare-ai-gateway", "https://gateway.ai.cloudflare.com"),
		).toBe("max_tokens")
		expect(chatGatewayOutputLimitField("cloudflare-workers-ai", "https://api.cloudflare.com")).toBe(
			"max_tokens",
		)
		expect(chatGatewayOutputLimitField("deepseek", "https://api.deepseek.com")).toBe("max_tokens")
		expect(chatGatewayOutputLimitField("google", "https://generativelanguage.googleapis.com")).toBe(
			"max_tokens",
		)
		expect(chatGatewayOutputLimitField("custom", "https://custom.example")).toBe("max_tokens")
	})
})

it("reports version 2 features only after opt-in and endpoint negotiation", () => {
	const legacy = { version: 1, reasoningText: false, images: false, toolHistory: false }
	const unavailable = { version: null, reasoningText: false, images: false, toolHistory: false }
	const advertised = { versions: [1, 2], image_models: ["weather"] } as const
	expect(resolveCustomHarnessCapabilities(1, advertised, "weather")).toEqual(legacy)
	expect(resolveCustomHarnessCapabilities(2, null, "weather")).toEqual(unavailable)
	expect(resolveCustomHarnessCapabilities(2, { versions: [1] }, "weather")).toEqual(unavailable)
	expect(resolveCustomHarnessCapabilities(2, advertised, "weather")).toEqual({
		version: 2,
		reasoningText: true,
		images: true,
		toolHistory: false,
	})
	expect(resolveCustomHarnessCapabilities(2, advertised, "Weather")).toEqual({
		version: 2,
		reasoningText: true,
		images: false,
		toolHistory: false,
	})
	expect(
		resolveCustomHarnessCapabilities(2, { ...advertised, toolHistory: true }, "weather"),
	).toEqual({
		version: 2,
		reasoningText: true,
		images: true,
		toolHistory: true,
	})
})
