import { describe, expect, it } from "@effect/vitest"
import { chatGatewayEffortFormat, harnessCapabilities } from "../src/Harness/Capabilities.ts"
import { HARNESS_IDS } from "../src/Protocol/HarnessIds.ts"
import { MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/Limits.ts"

describe("harnessCapabilities", () => {
	it("declares complete capability entries for every registered harness", () => {
		expect(Object.keys(harnessCapabilities).sort()).toEqual([...HARNESS_IDS].sort())
		for (const harness of HARNESS_IDS) {
			const caps = harnessCapabilities[harness]
			expect(caps.toolCallsPerTurn).toBe(MAX_TOOL_CALLS_PER_TURN)
			expect(caps.toolCallOverflow).toBe("fail-turn")
			expect(caps.parallelTools).not.toBe("unverified")
			expect(caps.crossTurnToolHistory).not.toBe("unverified")
			expect(["durable-object", "sandbox", "endpoint"]).toContain(caps.host)
			expect(["exact", "note"]).toContain(caps.detachedWait)
			if (harness === "custom") {
				expect(caps.host).toBe("endpoint")
				expect(caps.native.tools).toBe(false)
			} else {
				expect(caps.native.tools).toBe(true)
				expect(caps.crossTurnToolHistory).toBe(true)
			}
		}
	})

	it("classifies chat-gateway effort formats consistently", () => {
		expect(chatGatewayEffortFormat("openrouter", "https://openrouter.ai")).toBe("reasoning")
		expect(chatGatewayEffortFormat("custom", "https://ai-gateway.vercel.sh")).toBe("reasoning")
		expect(
			chatGatewayEffortFormat("cloudflare-ai-gateway", "https://gateway.ai.cloudflare.com"),
		).toBe("reasoning_effort")
		expect(chatGatewayEffortFormat("cloudflare-workers-ai", "https://api.cloudflare.com")).toBe(
			"reasoning_effort",
		)
		expect(chatGatewayEffortFormat("openai", "https://api.openai.com")).toBeUndefined()
	})
})
