import { MAX_SUBAGENT_TOOL_ROUNDS, SUBAGENT_TOOL_NAME } from "../Protocol/Subagents.ts"
import type { SubagentAgent, Subagents } from "../Protocol/Subagents.ts"

export { MAX_SUBAGENT_TOOL_ROUNDS, SUBAGENT_TOOL_NAME }

export const SUBAGENT_NOTE =
	"You are a subagent. Another agent delegated the task in the user message to you and reads only your final message, so end with a complete answer."

export const SUBAGENT_TOOL_DESCRIPTION =
	"Delegate a self-contained task to a subagent that shares your workspace, and get its final answer back."

export const SUBAGENT_TASK_DESCRIPTION = "Everything the subagent needs to know to do the task."

export const SUBAGENT_AGENT_DESCRIPTION = "Name of a listed agent; leave out for a copy of you."

export const SUBAGENT_UNAVAILABLE_ERROR = "Subagents are not available in this session."

export const SUBAGENT_EMPTY_ANSWER_ERROR = "The subagent finished without a text answer."

export const withSubagentNote = (instructions: string | null | undefined): string =>
	instructions === null || instructions === undefined || instructions.length === 0
		? SUBAGENT_NOTE
		: `${instructions}\n\n${SUBAGENT_NOTE}`

export const rosterSection = (config: Subagents): string => {
	const agents = config.agents ?? []
	const lines = [
		`Delegate self-contained tasks with the ${SUBAGENT_TOOL_NAME} tool. Subagents share your workspace. Calls in one response run in parallel, at most ${config.maxConcurrent} at once; you get each subagent's final answer as the tool result.`,
		agents.length === 0
			? "Every subagent is a copy of you."
			: "Leave out agent for a copy of you, or name one of these agents:",
		...agents.map(({ name, description }) =>
			description === undefined || description.length === 0
				? `- ${name}`
				: `- ${name}: ${description}`,
		),
	]
	return lines.join("\n")
}

export const withSubagentRosterContext = <
	T extends {
		readonly systemContext?: string
		readonly subagents?: Subagents
		readonly repliesOnly?: true
	},
>(
	request: T,
): T => {
	if (request.subagents === undefined || request.repliesOnly === true) {
		return request
	}
	const section = rosterSection(request.subagents)
	const existing = request.systemContext
	if (existing !== undefined && existing.includes(section)) {
		return request
	}
	return {
		...request,
		systemContext:
			existing === undefined || existing.length === 0 ? section : `${existing}\n\n${section}`,
	}
}

export const stripSubagentRosterContext = (
	systemContext: string | undefined,
	config: Subagents | undefined,
): string | undefined => {
	if (systemContext === undefined || config === undefined) {
		return systemContext
	}
	const section = rosterSection(config)
	if (systemContext === section) {
		return undefined
	}
	const suffixed = `\n\n${section}`
	if (systemContext.endsWith(suffixed)) {
		return systemContext.slice(0, systemContext.length - suffixed.length)
	}
	const prefixed = `${section}\n\n`
	if (systemContext.startsWith(prefixed)) {
		return systemContext.slice(prefixed.length)
	}
	return systemContext
}

export const subagentConcurrencyRefusal = (maxConcurrent: number): string =>
	`At most ${maxConcurrent} subagents run at once. Call ${SUBAGENT_TOOL_NAME} again after these finish.`

export const resolveListedSubagent = (
	config: Subagents,
	agentName: string | undefined,
):
	| { readonly ok: true; readonly listed: SubagentAgent | undefined }
	| { readonly ok: false; readonly error: string } => {
	if (agentName === undefined) {
		return { ok: true, listed: undefined }
	}
	const listed = config.agents?.find(({ name }) => name === agentName)
	if (listed !== undefined) {
		return { ok: true, listed }
	}
	const names = (config.agents ?? []).map(({ name }) => name)
	return {
		ok: false,
		error:
			names.length === 0
				? `There is no agent named ${agentName}. Leave out agent for a copy of you.`
				: `There is no agent named ${agentName}. Name one of: ${names.join(", ")}, or leave out agent.`,
	}
}

export const subagentStoppedError = (reason?: string): string =>
	`The subagent stopped without an answer${reason === undefined ? "" : ` (${reason})`}.`
