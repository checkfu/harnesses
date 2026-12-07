import { PI_DEFAULT_MAX_OUTPUT_TOKENS } from "../Pi/PiContextBudget.ts"
import type { AgentHarness } from "../Protocol/HarnessIds.ts"
import { MAX_TOOL_CALLS_PER_TURN } from "../Protocol/Limits.ts"

export interface HarnessCapability {
	readonly images: {
		/** These input paths also require a model that accepts images. */
		readonly user: boolean
		readonly toolResult: boolean
		/** MCP images can be saved to a workspace file where a workspace is available. */
		readonly mcp: "inline-for-vision-model" | "workspace-file"
	}
	readonly subagents: boolean
	/** Where the effort setting is handed off. Model and provider support still applies. */
	readonly effort: false | "model" | "engine" | "endpoint" | "chat-gateway"
	/** Whether a final reply can include model reasoning text. */
	readonly reasoningText: boolean
	/** Whether ordinary tools proposed in the same model response can run concurrently. */
	readonly parallelTools: boolean | "unverified"
	/** Threshold for the tool-call policy described by toolCallOverflow. */
	readonly toolCallsPerTurn: number
	readonly toolCallOverflow: "reject-waiting-call" | "tool-error" | "fail-turn"
	/** Whether earlier tool calls can carry forward within the same conversation. */
	readonly crossTurnToolHistory: boolean | "unverified"
	/** Whether the host can reattach to a remote step that was in flight during eviction. */
	readonly stepReattach: boolean | "not-applicable"
	readonly outputCap:
		| { readonly kind: "model" | "configured"; readonly maximumTokens: number }
		| { readonly kind: "vendor" }
		| { readonly kind: "endpoint"; readonly managedModelMaximumTokens: number }
}

const toolLimit = {
	toolCallsPerTurn: MAX_TOOL_CALLS_PER_TURN,
	toolCallOverflow: "fail-turn",
} as const

const stepped = {
	...toolLimit,
	images: { user: false, toolResult: false, mcp: "inline-for-vision-model" },
	subagents: false,
	reasoningText: false,
	parallelTools: false,
	crossTurnToolHistory: false,
	stepReattach: false,
	outputCap: { kind: "vendor" },
} as const

const alternate = {
	...toolLimit,
	subagents: false,
	reasoningText: false,
	crossTurnToolHistory: true,
	stepReattach: "not-applicable",
} as const

/** Capabilities of the current runtime paths. Successful runs still depend on the model and route. */
export const harnessCapabilities = {
	pi: {
		...toolLimit,
		images: { user: true, toolResult: true, mcp: "inline-for-vision-model" },
		subagents: true,
		effort: "model",
		reasoningText: true,
		parallelTools: true,
		crossTurnToolHistory: true,
		stepReattach: "not-applicable",
		outputCap: { kind: "model", maximumTokens: PI_DEFAULT_MAX_OUTPUT_TOKENS },
	},
	deepseek: {
		...alternate,
		images: { user: false, toolResult: false, mcp: "workspace-file" },
		effort: false,
		parallelTools: false,
		// The pinned DeepSeek engine configures this ceiling.
		outputCap: { kind: "configured", maximumTokens: 8_192 },
	},
	opencode: {
		...alternate,
		images: { user: true, toolResult: false, mcp: "inline-for-vision-model" },
		effort: "engine",
		reasoningText: true,
		parallelTools: true,
		outputCap: { kind: "configured", maximumTokens: 8_192 },
	},
	custom: {
		...stepped,
		images: { user: false, toolResult: false, mcp: "workspace-file" },
		effort: "endpoint",
		outputCap: { kind: "endpoint", managedModelMaximumTokens: 1_024 },
	},
	codex: { ...stepped, images: { ...stepped.images, user: true }, effort: "engine" },
	"claude-code": { ...stepped, images: { ...stepped.images, user: true }, effort: "engine" },
	antigravity: { ...stepped, images: { ...stepped.images, user: true }, effort: "chat-gateway" },
	"grok-build": { ...stepped, images: { ...stepped.images, user: true }, effort: "chat-gateway" },
} as const satisfies Readonly<Record<AgentHarness, HarnessCapability>>

/** Effort field used on the Antigravity and Grok Build Chat Completions routes. */
export const chatGatewayEffortFormat = (
	provider: string,
	origin: string,
): "reasoning" | "reasoning_effort" | undefined => {
	if (provider === "openrouter" || origin === "https://ai-gateway.vercel.sh") {
		return "reasoning"
	}
	if (provider === "cloudflare-ai-gateway" || provider === "cloudflare-workers-ai") {
		return "reasoning_effort"
	}
	return undefined
}
