export const HARNESS_IDS = [
	"pi",
	"deepseek",
	"opencode",
	"custom",
	"codex",
	"claude-code",
	"antigravity",
	"grok-build",
] as const

export type AgentHarness = (typeof HARNESS_IDS)[number]
const ids: ReadonlySet<unknown> = new Set(HARNESS_IDS)
export const isAgentHarness = (id: unknown): id is AgentHarness => ids.has(id)
