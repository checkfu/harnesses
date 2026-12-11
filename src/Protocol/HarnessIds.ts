export const ACTIVE_HARNESS_IDS = [
	"pi",
	"deepseek",
	"opencode",
	"custom",
	"codex",
	"claude-code",
] as const

export type ActiveAgentHarness = (typeof ACTIVE_HARNESS_IDS)[number]

export const PARKED_HARNESS_IDS = ["antigravity", "grok-build"] as const

export type ParkedAgentHarness = (typeof PARKED_HARNESS_IDS)[number]

export const HARNESS_IDS = [...ACTIVE_HARNESS_IDS, ...PARKED_HARNESS_IDS] as const

export type AgentHarness = (typeof HARNESS_IDS)[number]
const activeIds: ReadonlySet<unknown> = new Set(ACTIVE_HARNESS_IDS)
const parkedIds: ReadonlySet<unknown> = new Set(PARKED_HARNESS_IDS)
const ids: ReadonlySet<unknown> = new Set(HARNESS_IDS)
export const isActiveAgentHarness = (id: unknown): id is ActiveAgentHarness => activeIds.has(id)
export const isParkedAgentHarness = (id: unknown): id is ParkedAgentHarness => parkedIds.has(id)
export const isAgentHarness = (id: unknown): id is AgentHarness => ids.has(id)
