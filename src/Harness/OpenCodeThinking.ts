import type { SessionRequestOptions } from "@opencode/plugin/promise/session"
import type { AgentEffort } from "../Protocol/ModelEffort.ts"

const MIN_MANUAL_THINKING_BUDGET = 1024
const ADAPTIVE_THINKING = { type: "adaptive", display: "summarized" } as const
const MANUAL_THINKING_BUDGETS: Readonly<Record<AgentEffort, number>> = {
	low: 2048,
	medium: 8192,
	high: 16_384,
	xhigh: 24_576,
	max: 31_999,
}

const parseClaudeModel = (modelId: string) => {
	const id = modelId.toLowerCase()
	const versionFirst =
		/(?:^|[./:-])claude-(\d{1,2})(?:[.-](\d{1,2}))?-(opus|sonnet|haiku|fable|mythos)(?:$|[-:@.])/u.exec(
			id,
		)
	if (versionFirst !== null) {
		return {
			family: versionFirst[3] ?? "",
			major: Number(versionFirst[1]),
			minor: Number(versionFirst[2] ?? 0),
		} as const
	}
	const familyFirst =
		/(?:^|[./:-])(?:claude-)?(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[.-](\d{1,2}))?(?:$|[-:@.])/u.exec(
			id,
		)
	if (familyFirst !== null) {
		return {
			family: familyFirst[1] ?? "",
			major: Number(familyFirst[2]),
			minor: Number(familyFirst[3] ?? 0),
		} as const
	}
	return id.includes("mythos-preview")
		? ({ family: "mythos", major: 5, minor: 0 } as const)
		: undefined
}

export interface OpenCodeThinkingOptions {
	readonly thinking?:
		| { readonly type: "adaptive"; readonly display: "summarized" }
		| { readonly type: "enabled"; readonly budgetTokens: number }
	readonly effort?: AgentEffort
}

export const openCodeThinkingOptions = (
	modelId: string,
	effort: AgentEffort,
	outputLimit: number,
): OpenCodeThinkingOptions => {
	const claude = parseClaudeModel(modelId)
	if (claude === undefined) {
		return { thinking: ADAPTIVE_THINKING, effort }
	}
	if (claude.major < 3 || (claude.major === 3 && claude.minor < 7)) {
		return {}
	}
	const manual =
		(claude.major === 3 && claude.minor === 7) || (claude.major === 4 && claude.minor < 6)
	if (manual) {
		const maxBudget = outputLimit - 1
		const thinking =
			maxBudget >= MIN_MANUAL_THINKING_BUDGET
				? ({
						type: "enabled",
						budgetTokens: Math.min(MANUAL_THINKING_BUDGETS[effort], maxBudget),
					} as const)
				: undefined
		const opus45 = claude.family === "opus" && claude.major === 4 && claude.minor === 5
		return {
			...(thinking === undefined ? {} : { thinking }),
			...(opus45 ? { effort: effort === "xhigh" || effort === "max" ? "high" : effort } : {}),
		}
	}
	if (claude.major === 4 && claude.minor === 6) {
		return {
			thinking: ADAPTIVE_THINKING,
			effort: effort === "xhigh" ? "high" : effort,
		}
	}
	return { thinking: ADAPTIVE_THINKING, effort }
}

export const DEFAULT_OPENCODE_CONTEXT_WINDOW = 128_000

export const resolveOpenCodeContextWindow = (modelContextWindow?: number): number =>
	modelContextWindow !== undefined &&
	Number.isSafeInteger(modelContextWindow) &&
	modelContextWindow > 0
		? modelContextWindow
		: DEFAULT_OPENCODE_CONTEXT_WINDOW

export const applyOpenCodeThinkingOptions = (
	options: SessionRequestOptions,
	modelId: string,
	effort: AgentEffort | undefined,
	outputLimit: number,
): void => {
	if (effort === undefined) {
		return
	}
	const reasoning = openCodeThinkingOptions(modelId, effort, outputLimit)
	if (reasoning.thinking !== undefined) {
		options["thinking"] = reasoning.thinking
	} else {
		delete options["thinking"]
	}
	if (reasoning.effort !== undefined) {
		options["effort"] = reasoning.effort
	} else {
		delete options["effort"]
	}
}
