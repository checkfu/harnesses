import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { clampThinkingLevel } from "@earendil-works/pi-ai"
import type { Api, Model } from "@earendil-works/pi-ai"
import {
	ProviderDoc,
	ROOT_CONVERSATION_ID,
	configure,
	defineExtension,
	defineTool,
} from "@earendil-works/pi-durable"
import type {
	AgentChange,
	ConversationId,
	EntryRecord,
	Extension,
	Harness,
	HookApi,
	TaskId,
	ToolExecutionResult,
	ToolRegistration,
	ToolTaskInput,
	Tx,
} from "@earendil-works/pi-durable"
import { obj, opt, str } from "@earendil-works/pi-schema"
import type { Context } from "@earendil-works/chord/context"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { BUILTIN_TOOL_NAMES, builtinPermission, builtinToolOf } from "../Protocol/BuiltinTools.ts"
import type { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { SubagentDoc } from "./PiDocRegistry.ts"
import { conversationIdOf, filteredTool } from "./PiBrands.ts"
import { MAX_SUBAGENT_TOOL_ROUNDS, SUBAGENT_TOOL_NAME } from "../Protocol/Subagents.ts"
import type { SubagentAgent, Subagents } from "../Protocol/Subagents.ts"
import { toolUseId } from "../Protocol/ToolEventBounds.ts"
import type { McpToolOf } from "../Protocol/ToolEventBounds.ts"

const SUBAGENT_EXTENSION = "checkfu.subagent"
export const SUBAGENT_MEMO = "checkfu.subagent"

const SUBAGENT_NOTE =
	"You are a subagent. Another agent delegated the task in the user message to you and reads only your final message, so end with a complete answer."

const SubagentMemo = Schema.Struct({ conversation: Schema.Int })
const readMemos = Schema.decodeUnknownOption(Schema.Struct({ [SUBAGENT_MEMO]: SubagentMemo }))

/** The child conversation of a subagent call, once the call has created it. */
export const subagentConversationOf = (memos: unknown): ConversationId | undefined =>
	Option.match(readMemos(memos), {
		onNone: () => undefined,
		onSome: (read) => conversationIdOf(read[SUBAGENT_MEMO].conversation),
	})

export const subagentRequestId = (taskId: TaskId): string => `subagent:${taskId}`

export interface SubagentOptions {
	/** The current turn's subagent configuration; undefined turns the tool off. */
	readonly config: () => Subagents | undefined
	readonly model?: (provider: string, modelId: string) => Model<Api> | undefined
	/** Called with each child's provider session ID, so the host can tell child model requests apart. */
	readonly onChild?: (providerSessionId: string) => void
}

const failure = (text: string): ToolExecutionResult => ({
	output: [{ type: "text", text }],
	isError: true,
})

const enabledBuiltins = (builtins: BuiltinTools | undefined): Array<ToolRegistration> =>
	BUILTIN_TOOL_NAMES.filter((name) => builtinPermission(builtins, name) !== null).map(filteredTool)

const withNote = (instructions: string | null | undefined) =>
	instructions === null || instructions === undefined || instructions.length === 0
		? SUBAGENT_NOTE
		: `${instructions}\n\n${SUBAGENT_NOTE}`

const isModelCall = (input: unknown): input is Extract<ToolTaskInput, { kind: "model" }> =>
	Predicate.hasProperty(input, "kind") &&
	input.kind === "model" &&
	Predicate.hasProperty(input, "assistant") &&
	typeof input.assistant === "number"

/** The position of this call among the subagent calls of its model response. */
const positionInRound = async (tx: Tx, taskId: TaskId, callId: string): Promise<number> => {
	const input = (await tx.task(taskId))?.input
	if (!isModelCall(input)) {
		return 0
	}
	const entry = await tx.entry(input.assistant)
	const calls = (entry?.model ?? []).flatMap((message) =>
		message.role === "assistant"
			? message.content.flatMap((block) =>
					block.type === "toolCall" && block.name === SUBAGENT_TOOL_NAME ? [block.id] : [],
				)
			: [],
	)
	return Math.max(0, calls.indexOf(callId))
}

const answerText = (entry: EntryRecord | undefined): string =>
	(entry?.model ?? [])
		.flatMap((message) =>
			message.role === "assistant"
				? message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
				: [],
		)
		.join("")

const rosterSection = (config: Subagents): string => {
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

export const subagentExtension = (options: SubagentOptions): Extension => {
	const extension: Extension = defineExtension({
		name: SUBAGENT_EXTENSION,
		sections: [
			{
				key: "subagents",
				render: ({ agent }) => {
					const config = options.config()
					return config !== undefined && agent.tools.some(({ name }) => name === SUBAGENT_TOOL_NAME)
						? rosterSection(config)
						: undefined
				},
			},
		],
		tools: [
			defineTool({
				name: SUBAGENT_TOOL_NAME,
				description:
					"Delegate a self-contained task to a subagent that shares your workspace, and get its final answer back.",
				parameters: obj({
					task: str({ description: "Everything the subagent needs to know to do the task." }),
					agent: opt(str({ description: "Name of a listed agent; leave out for a copy of you." })),
				}),
				callers: ["model"],
				replay: "safe",
				execute: async (args, api, context) => {
					const config = options.config()
					if (config === undefined) {
						return failure("Subagents are not available in this session.")
					}
					const position = await api.commit(
						(tx) => positionInRound(tx, api.taskId, api.callId),
						context,
					)
					if (position >= config.maxConcurrent) {
						return failure(
							`At most ${config.maxConcurrent} subagents run at once. Call ${SUBAGENT_TOOL_NAME} again after these finish.`,
						)
					}
					const listed: SubagentAgent | undefined =
						args.agent === undefined
							? undefined
							: config.agents?.find(({ name }) => name === args.agent)
					if (args.agent !== undefined && listed === undefined) {
						const names = (config.agents ?? []).map(({ name }) => name)
						return failure(
							names.length === 0
								? `There is no agent named ${args.agent}. Leave out agent for a copy of you.`
								: `There is no agent named ${args.agent}. Name one of: ${names.join(", ")}, or leave out agent.`,
						)
					}
					const parent = await api.agent(context)
					const change: AgentChange =
						listed === undefined
							? {
									extensions: { remove: [extension] },
									maxTurns: MAX_SUBAGENT_TOOL_ROUNDS,
									instructions: withNote(parent.instructions),
								}
							: {
									extensions: { remove: [extension] },
									maxTurns: MAX_SUBAGENT_TOOL_ROUNDS,
									instructions: withNote(listed.system),
									model: { provider: listed.provider, modelId: listed.modelId },
									thinkingLevel:
										listed.effort === undefined
											? null
											: (() => {
													const model = options.model?.(listed.provider, listed.modelId)
													return model === undefined
														? listed.effort
														: clampThinkingLevel(model, listed.effort)
												})(),
									tools: enabledBuiltins(listed.builtins),
									modelTools: null,
								}
					const child = await api.commit(async (tx) => {
						// The ownership index finds the child again when a crash reruns this call.
						const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0]
						if (existing !== undefined) {
							return existing.id
						}
						const created = await tx.createConversation({
							ownership: { kind: "task", taskId: api.taskId },
						})
						await configure(tx, created.id, change)
						const state = await tx.doc(SubagentDoc, created.id)
						if (listed !== undefined) {
							state.agent = listed.name
							if (listed.builtins !== undefined) {
								state.builtins = listed.builtins
							}
						}
						return created.id
					}, context)
					await api.memo(SUBAGENT_MEMO, { conversation: child }, context)
					const provider = await api.snapshot(ProviderDoc, child, context)
					if (provider !== undefined) {
						options.onChild?.(provider.sessionId)
					}
					const handle = await api.conversation(child, context)
					if (handle === undefined) {
						return failure("The subagent could not start.")
					}
					const submission = await handle.submit(
						{ type: "input", content: args.task, requestId: subagentRequestId(api.taskId) },
						context,
					)
					const settled = await submission.wait(context)
					if (settled.status !== "done" || settled.answer === undefined) {
						return failure(
							`The subagent stopped without an answer${settled.reason === undefined ? "" : ` (${settled.reason})`}.`,
						)
					}
					const answer = await api.commit((tx) => tx.entry(settled.answer), context)
					const text = answerText(answer)
					return text.length === 0
						? failure("The subagent finished without a text answer.")
						: { output: [{ type: "text", text }] }
				},
			}),
		],
	})
	return extension
}

/**
 * A listed agent's child runs with that agent's built-in tool configuration; everything else uses `base`.
 */
export const subagentToolOf = async <T extends McpToolOf>(
	read: Pick<HookApi, "snapshot" | "conversationId">,
	base: T,
	context: Context,
): Promise<T | McpToolOf> => {
	if (read.conversationId === ROOT_CONVERSATION_ID) {
		return base
	}
	const state = await read.snapshot(SubagentDoc, read.conversationId, context)
	return listedToolOf(state, base)
}

const listedToolOf = <T extends McpToolOf>(
	state: { readonly agent: string; readonly builtins?: BuiltinTools } | undefined,
	base: T,
): T | McpToolOf =>
	state === undefined || state.agent.length === 0
		? base
		: (name) => builtinToolOf(state.builtins ?? {}, name)

export interface SubagentChild {
	readonly conversation: ConversationId
	readonly owner: TaskId
	/** The tool use ID of the subagent call that owns the child. */
	readonly subagent_id: string
	readonly toolOf: (base: McpToolOf) => McpToolOf
}

/** Children of the root conversation created after `after`, oldest first. */
export const subagentChildren = async (
	pi: Harness,
	turn: number,
	after: number,
): Promise<ReadonlyArray<SubagentChild>> => {
	const records = await pi.commit(
		(tx) =>
			tx.scanConversations({ ownerConversationId: ROOT_CONVERSATION_ID, order: "descending" }, 64),
		BACKGROUND_CONTEXT,
	)
	const children: Array<SubagentChild> = []
	for (const record of records.items) {
		if (record.id <= after) {
			break
		}
		if (record.owner === undefined) {
			continue
		}
		const state = await pi.snapshot(SubagentDoc, record.id, BACKGROUND_CONTEXT)
		children.push({
			conversation: record.id,
			owner: record.owner.taskId,
			subagent_id: toolUseId(turn, record.owner.taskId),
			toolOf: (base) => listedToolOf(state, base),
		})
	}
	return children.reverse()
}
