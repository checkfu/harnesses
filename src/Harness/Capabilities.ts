import type { AgentHarness } from "../Protocol/HarnessIds.ts"
import { MAX_MODEL_OUTPUT_TOKENS, MAX_TOOL_CALLS_PER_TURN } from "../Protocol/Limits.ts"

export type HarnessHost = "durable-object" | "sandbox" | "endpoint"
export type HarnessStatus = "active" | "parked"

export interface NativeHarnessCapabilities {
	readonly tools: boolean
	readonly skills: "native" | "prompt"
	readonly instructions: "native" | "prompt"
	readonly web: "none" | "provider" | "local" | "both"
	readonly subagents: boolean
}

export interface HarnessCapability {
	readonly status: HarnessStatus
	readonly host: HarnessHost
	readonly native: NativeHarnessCapabilities
	readonly detachedWait: "exact" | "note"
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
	/** Whether ordinary Checkfu tools proposed in the same model response can run concurrently. */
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
		| {
				readonly kind: "endpoint"
				readonly managedModelMaximumTokens: number
				readonly managedModelV2MaximumTokens?: number
		  }
}

const toolLimit = {
	toolCallsPerTurn: MAX_TOOL_CALLS_PER_TURN,
	toolCallOverflow: "fail-turn",
} as const

const stepped = {
	...toolLimit,
	status: "active" as const,
	host: "endpoint" as const,
	native: {
		tools: false,
		skills: "prompt" as const,
		instructions: "prompt" as const,
		web: "none" as const,
		subagents: false,
	},
	detachedWait: "exact" as const,
	images: { user: false, toolResult: false, mcp: "inline-for-vision-model" },
	subagents: true,
	reasoningText: false,
	parallelTools: false,
	crossTurnToolHistory: false,
	stepReattach: false,
	outputCap: { kind: "vendor" },
} as const

const native = {
	...stepped,
	host: "sandbox" as const,
	crossTurnToolHistory: true,
	stepReattach: true,
	images: { ...stepped.images, user: true, toolResult: true },
	reasoningText: true,
	outputCap: { kind: "model", maximumTokens: MAX_MODEL_OUTPUT_TOKENS },
} as const

const alternate = {
	...toolLimit,
	status: "active" as const,
	host: "durable-object" as const,
	detachedWait: "exact" as const,
	subagents: true,
	reasoningText: false,
	crossTurnToolHistory: true,
	stepReattach: "not-applicable",
} as const

/**
 * Baseline capabilities. Custom endpoints default to protocol 1. Use
 * `resolveCustomHarnessCapabilities` after discovery for optional protocol 2 features.
 */
export const harnessCapabilities = {
	pi: {
		...toolLimit,
		status: "active",
		host: "durable-object",
		native: {
			tools: true,
			skills: "prompt",
			instructions: "prompt",
			web: "none",
			subagents: true,
		},
		detachedWait: "exact",
		images: { user: true, toolResult: true, mcp: "inline-for-vision-model" },
		subagents: true,
		effort: "model",
		reasoningText: true,
		parallelTools: true,
		crossTurnToolHistory: true,
		stepReattach: "not-applicable",
		outputCap: { kind: "model", maximumTokens: MAX_MODEL_OUTPUT_TOKENS },
	},
	deepseek: {
		...alternate,
		native: {
			tools: true,
			skills: "native",
			instructions: "prompt",
			web: "local",
			subagents: false,
		},
		images: { user: true, toolResult: true, mcp: "inline-for-vision-model" },
		effort: "model",
		reasoningText: true,
		parallelTools: true,
		// Direct or uncataloged routes keep the engine's 8,192-token default.
		outputCap: { kind: "model", maximumTokens: MAX_MODEL_OUTPUT_TOKENS },
	},
	opencode: {
		...alternate,
		native: {
			tools: true,
			skills: "native",
			instructions: "prompt",
			web: "local",
			subagents: false,
		},
		images: { user: true, toolResult: true, mcp: "inline-for-vision-model" },
		effort: "engine",
		reasoningText: true,
		parallelTools: true,
		outputCap: { kind: "model", maximumTokens: MAX_MODEL_OUTPUT_TOKENS },
	},
	custom: {
		...stepped,
		// BYOH v1/v2 steps exchange one tool call at a time; approvals park serially in the DO cursor.
		images: { user: false, toolResult: false, mcp: "workspace-file" },
		effort: "endpoint",
		outputCap: {
			kind: "endpoint",
			managedModelMaximumTokens: 1024,
			managedModelV2MaximumTokens: MAX_MODEL_OUTPUT_TOKENS,
		},
	},
	codex: {
		...native,
		native: {
			tools: true,
			skills: "native",
			instructions: "native",
			web: "provider",
			subagents: false,
		},
		detachedWait: "exact",
		parallelTools: true,
		effort: "engine",
	},
	"claude-code": {
		...native,
		native: {
			tools: true,
			skills: "native",
			instructions: "native",
			web: "both",
			subagents: false,
		},
		detachedWait: "exact",
		parallelTools: true,
		effort: "engine",
	},
	antigravity: {
		...native,
		status: "parked",
		native: {
			tools: true,
			skills: "native",
			instructions: "native",
			web: "provider",
			subagents: false,
		},
		// Pinned Antigravity Python SDK parks one MCP call per step and resumes across container replacement via authoritative completed_tool_calls.
		detachedWait: "note",
		effort: "chat-gateway",
	},
	"grok-build": {
		...native,
		status: "parked",
		native: {
			tools: true,
			skills: "native",
			instructions: "native",
			web: "provider",
			subagents: false,
		},
		// Pinned Grok ACP binary parks one MCP call per step and resumes across container replacement via authoritative completed_tool_calls.
		detachedWait: "note",
		effort: "chat-gateway",
	},
} as const satisfies Readonly<Record<AgentHarness, HarnessCapability>>

const CHAT_REASONING_PROVIDERS = new Set(["openrouter", "vercel-ai-gateway"])
const CHAT_REASONING_ORIGINS = new Set(["https://openrouter.ai", "https://ai-gateway.vercel.sh"])
const CHAT_REASONING_EFFORT_PROVIDERS = new Set([
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"openai",
	"xai",
	"google",
	"google-gemini",
	"deepseek",
	"groq",
	"together",
	"fireworks",
	"mistral",
	"cerebras",
	"deepinfra",
])
const CHAT_REASONING_EFFORT_ORIGINS = new Set([
	"https://gateway.ai.cloudflare.com",
	"https://api.cloudflare.com",
	"https://api.openai.com",
	"https://api.x.ai",
	"https://generativelanguage.googleapis.com",
	"https://api.deepseek.com",
	"https://api.groq.com",
	"https://api.together.ai",
	"https://api.fireworks.ai",
	"https://api.mistral.ai",
	"https://api.cerebras.ai",
	"https://api.deepinfra.com",
])

/** Effort field used on the Antigravity and Grok Build Chat Completions routes. */
export const chatGatewayEffortFormat = (
	provider: string,
	origin: string,
): "reasoning" | "reasoning_effort" | undefined => {
	if (CHAT_REASONING_PROVIDERS.has(provider) || CHAT_REASONING_ORIGINS.has(origin)) {
		return "reasoning"
	}
	if (CHAT_REASONING_EFFORT_PROVIDERS.has(provider) || CHAT_REASONING_EFFORT_ORIGINS.has(origin)) {
		return "reasoning_effort"
	}
	return undefined
}

const CHAT_MAX_COMPLETION_TOKENS_PROVIDERS = new Set(["openrouter", "openai", "xai"])
const CHAT_MAX_COMPLETION_TOKENS_ORIGINS = new Set([
	"https://openrouter.ai",
	"https://api.openai.com",
	"https://api.x.ai",
])

export const chatGatewayOutputLimitField = (
	provider: string,
	origin: string,
): "max_completion_tokens" | "max_tokens" => {
	if (
		CHAT_MAX_COMPLETION_TOKENS_PROVIDERS.has(provider) ||
		CHAT_MAX_COMPLETION_TOKENS_ORIGINS.has(origin)
	) {
		return "max_completion_tokens"
	}
	return "max_tokens"
}
