import type { AgentTool, CustomTool } from "../Protocol/Connectors.ts"
import { toolUseDisplay, toolUseId, toolUseOf, turnCalls } from "../Protocol/ToolEventBounds.ts"
import type { ToolDisplay, TurnCalls } from "../Protocol/ToolEventBounds.ts"
import {
	MAX_ACTION_INPUT_JSON_LENGTH,
	MAX_TOOL_CALLS_PER_TURN,
	PermissionSource,
	ResourceId,
	ToolAnnotations,
	ToolTitle,
} from "../Protocol/SessionFields.ts"
import type { Unattended } from "../Protocol/SessionFields.ts"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { isJsonValue } from "@earendil-works/chord/json"
import {
	ROOT_CONVERSATION_ID,
	GenerationTask,
	ToolTask,
	defineExtension,
	defineSignal,
	defineTask,
	hook,
	hookTask,
} from "@earendil-works/pi-durable"
import type {
	ConversationId,
	Extension,
	Harness,
	JsonObject,
	SignalResult,
	SignalToken,
	TaskId,
	ToolHookCall,
	ToolRegistration,
} from "@earendil-works/pi-durable"
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import { BUILTIN_TOOL_SERVER } from "../Protocol/BuiltinTools.ts"
import { MCP_UNCONFIRMED_KEY, mcpFailureText } from "./PiMcpTypes.ts"
import { blockAtGate } from "./PiRejection.ts"
import {
	SUBAGENT_MEMO,
	subagentConversationOf,
	subagentRequestId,
	subagentToolOf,
} from "./Subagent.ts"
import type { HarnessImage } from "../Harness/TurnContract.ts"
import { TOOL_LIMIT_MESSAGE } from "../Harness/ToolLimit.ts"
import { contentWithImages, hasImages } from "./PiImages.ts"

export const ToolConfirmationSignal = defineSignal({
	name: "checkfu.tool_confirmation",
	version: 1,
	schema: obj({ allow: bool(), deny_message: str() }),
})

export const CustomToolResultSignal = defineSignal({
	name: "checkfu.custom_tool_result",
	version: 1,
	schema: obj({
		text: str(),
		is_error: bool(),
		images: opt(arr(obj({ media_type: str(), data: str() }))),
	}),
})

const ANSWER = "answer"

export const ACTION_MEMO = "checkfu.action"

export const ActionMemo = Schema.Struct({
	awaits: Schema.Literals(["confirmation", "result"]),
	name: Schema.String,
	mcp_server_name: Schema.String,
	tool_title: Schema.optionalKey(ToolTitle),
	tool_annotations: Schema.optionalKey(ToolAnnotations),
	permission_source: Schema.optionalKey(PermissionSource),
	authorization: Schema.optionalKey(ToolAuthorization),
	input: Schema.JsonObject,
})
export type ActionMemo = typeof ActionMemo.Type
const readMemo = Schema.decodeUnknownOption(ActionMemo)
export const actionAuthorization = (value: unknown) =>
	Option.getOrUndefined(readMemo(value))?.authorization

export type Permission = "allow" | "ask"

export interface PermissionDecision {
	readonly permission: Permission
	readonly source: PermissionSource
}

export const mcpPermission = (
	tools: ReadonlyArray<AgentTool>,
	server: string,
	tool: { readonly name: string; readonly annotations?: { readonly readOnlyHint?: boolean } },
): PermissionDecision | null => {
	const toolset = tools.find(
		(declared) =>
			(declared.type === "mcp_toolset" && declared.mcp_server_name === server) ||
			(declared.type === "openapi_toolset" && declared.name === server),
	)
	if (toolset?.type !== "mcp_toolset" && toolset?.type !== "openapi_toolset") {
		return { permission: "ask", source: "default" }
	}
	const named = toolset.configs?.find((config) => config.name === tool.name)
	const defaults = toolset.default_config
	if ((named?.enabled ?? defaults?.enabled) === false) {
		return null
	}
	const policy = named?.permission_policy?.type ?? defaults?.permission_policy?.type
	if (policy === "allow_read_only") {
		if (toolset.type === "openapi_toolset") {
			const method = toolset.operations.find((operation) => operation.name === tool.name)?.method
			return {
				permission: method === "get" || method === "head" ? "allow" : "ask",
				source: "method",
			}
		}
		return {
			permission: tool.annotations?.readOnlyHint === true ? "allow" : "ask",
			source: "annotation",
		}
	}
	return {
		permission: policy === "always_allow" ? "allow" : "ask",
		source: named?.permission_policy === undefined ? "default" : "configured",
	}
}

const publishable = Schema.is(ResourceId)

export type GateDecision =
	| { readonly kind: "run" }
	| (ToolDisplay & {
			readonly kind: "ask"
			readonly server: string
			readonly tool: string
			readonly authorization?: ToolAuthorization | null
	  })
	| { readonly kind: "refuse"; readonly message: string }

export const gateDecision = (
	call: Pick<ToolHookCall, "name" | "parent">,
	toolOf: (name: string) =>
		| (ToolDisplay & {
				readonly server: string
				readonly tool: string
				readonly permission?: Permission
				readonly authorization?: ToolAuthorization | null
		  })
		| undefined,
	attendance?: Unattended,
): GateDecision => {
	const mcp = toolOf(call.name)
	if (mcp === undefined || mcp.permission !== "ask") {
		return { kind: "run" }
	}
	if (attendance !== undefined && attendance.approvals !== "wait") {
		return {
			kind: "refuse",
			message: `${mcp.tool} needs a person's approval. This session was started by an automation. Continue without the tool and explain what you could not do.`,
		}
	}
	if (call.parent !== undefined) {
		return {
			kind: "refuse",
			message: `${mcp.tool} needs a person's approval, which a script cannot wait for. Call ${call.name} directly as its own tool call and it will ask the user for approval.`,
		}
	}
	if (!publishable(mcp.tool)) {
		return {
			kind: "refuse",
			message: `This tool of ${mcp.server} has a name too long to ask a person about, so it cannot be called.`,
		}
	}
	return {
		kind: "ask",
		server: mcp.server,
		tool: mcp.tool,
		...(mcp.title === undefined ? {} : { title: mcp.title }),
		...(mcp.annotations === undefined ? {} : { annotations: mcp.annotations }),
		...(mcp.permissionSource === undefined ? {} : { permissionSource: mcp.permissionSource }),
		...(mcp.authorization === undefined ? {} : { authorization: mcp.authorization }),
	}
}

const jsonObjectOf = (value: unknown): JsonObject | undefined =>
	isJsonValue(value) && typeof value === "object" && value !== null && !Array.isArray(value)
		? value
		: undefined

const fitsAnAction = (input: JsonObject): boolean =>
	JSON.stringify(input).length <= MAX_ACTION_INPUT_JSON_LENGTH

const tooLarge = (name: string) =>
	`The arguments of ${name} are more than ${MAX_ACTION_INPUT_JSON_LENGTH} characters of JSON, too large to wait on an answer. Call it with smaller arguments.`

const denial = (message: string) =>
	message.length === 0 ? "The user denied this call." : `The user denied this call: ${message}`

const NOBODY_ANSWERS =
	"This tool needs a result from the owner's application. This session was started by an automation. Continue without the tool and explain what you could not do."

const TURN_FULL = `This turn has recorded ${MAX_TOOL_CALLS_PER_TURN} tool calls, its limit, so a call that waits for an answer cannot start in it. Finish the turn; the call can be made in the next one.`

export const StopAtToolLimitState = Schema.Struct({ phase: Schema.Literal("stop") })

const StopAtToolLimit = defineTask({
	name: "checkfu.stop-at-tool-limit",
	version: 1,
	initial: (_: null): typeof StopAtToolLimitState.Type => ({ phase: "stop" }),
	phases: {
		stop: async (_task, runtime, context) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }),
				context,
			),
	},
	abort: async (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
})

export const actionsExtension = (
	baseToolOf: Parameters<typeof gateDecision>[1],
	calls: Pick<TurnCalls, "admit"> = turnCalls(),
	waitsForAResult: (name: string) => boolean = () => false,
	unattended: () => Unattended | undefined = () => undefined,
	toolLimit?: { readonly reached: () => boolean; readonly mark: () => void },
): Extension =>
	defineExtension({
		name: "checkfu.actions",
		tasks: [StopAtToolLimit],
		hooks: [
			hook(GenerationTask, {
				afterTools: () =>
					toolLimit?.reached() === true ? { tasks: [hookTask(StopAtToolLimit, null)] } : undefined,
			}),
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const toolOf = await subagentToolOf(api, baseToolOf, context)
					const placed = () =>
						(call.parent === undefined || calls.admit(call.parent.taskId)) &&
						calls.admit(api.taskId)
					const exhausted = () => {
						toolLimit?.mark()
						return blockAtGate(api, toolLimit === undefined ? TURN_FULL : TOOL_LIMIT_MESSAGE, context)
					}
					const attendance = unattended()
					const decision = gateDecision(call, toolOf, attendance)
					if (decision.kind === "run") {
						if (!waitsForAResult(call.name)) {
							return toolLimit === undefined || placed() ? undefined : exhausted()
						}
						if (attendance?.custom_tools === "refuse") {
							return blockAtGate(api, NOBODY_ANSWERS, context)
						}
						if (!fitsAnAction(jsonObjectOf(call.arguments) ?? {})) {
							return blockAtGate(api, tooLarge(call.name), context)
						}
						return placed() ? undefined : exhausted()
					}
					if (decision.kind === "refuse") {
						return blockAtGate(api, decision.message, context)
					}
					const input = jsonObjectOf(call.arguments) ?? {}
					if (!fitsAnAction(input)) {
						return blockAtGate(api, tooLarge(decision.tool), context)
					}
					if (!placed()) {
						return exhausted()
					}
					if ((await api.memo(ACTION_MEMO, context)) === undefined) {
						await api.memo(
							ACTION_MEMO,
							{
								awaits: "confirmation",
								name: decision.tool,
								mcp_server_name: decision.server,
								...toolUseDisplay(decision),
								input,
								...(!decision.authorization ? {} : { authorization: decision.authorization }),
							},
							context,
						)
					}
					const answer = await api.readSignal(ToolConfirmationSignal, ANSWER, context)
					if (answer === undefined) {
						return { sleep: { signals: [ToolConfirmationSignal.key(ANSWER)] } }
					}
					return answer.kind === "value" && answer.value.allow
						? undefined
						: blockAtGate(
								api,
								answer.kind === "value" ? denial(answer.value.deny_message) : denial(""),
								context,
							)
				},
				afterTool: async (call, result, api, context) => {
					const toolOf = await subagentToolOf(api, baseToolOf, context)
					const waited = (await api.memo(ACTION_MEMO, context)) !== undefined
					// Pi reports an interrupted execution intent on recovery and never reruns it.
					const gated = toolOf(call.name)
					const interrupted =
						gated !== undefined &&
						gated.server !== BUILTIN_TOOL_SERVER &&
						result.diagnostics?.some(({ code }) => code === "interrupted") === true
					if (!waited && !interrupted) {
						return undefined
					}
					const details =
						typeof result.details === "object" &&
						result.details !== null &&
						!Array.isArray(result.details)
							? result.details
							: {}
					return {
						...result,
						details: {
							...details,
							...(waited ? { checkfu_action: true } : {}),
							...(interrupted ? { [MCP_UNCONFIRMED_KEY]: true } : {}),
						},
						...(interrupted
							? {
									output: [
										{
											type: "text" as const,
											text: mcpFailureText({
												unconfirmed: true,
												message: "Execution was interrupted before a tool result was recorded.",
											}),
										},
										...(result.output ?? []),
									],
								}
							: {}),
					}
				},
			}),
		],
	})

export const waitedOnAnAnswer = (details: unknown): boolean =>
	typeof details === "object" &&
	details !== null &&
	(details as { readonly checkfu_action?: unknown }).checkfu_action === true

export const customToolsExtension = (tools: ReadonlyArray<CustomTool>): Extension =>
	defineExtension({
		name: "checkfu.custom-tools",
		tools: tools.map((tool): ToolRegistration => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.input_schema,
			callers: ["model"],
			replay: "safe",
			execute: async (args, api, context) => {
				const answer = await api.readSignal(CustomToolResultSignal, ANSWER, context)
				if (answer !== undefined) {
					return answer.kind === "value"
						? {
								output:
									answer.value.images === undefined
										? [{ type: "text", text: answer.value.text }]
										: contentWithImages(answer.value.text, answer.value.images),
								isError: answer.value.is_error,
							}
						: { output: [{ type: "text", text: "No result arrived." }], isError: true }
				}
				const input = jsonObjectOf(args) ?? {}
				if (!fitsAnAction(input)) {
					return { output: [{ type: "text", text: tooLarge(tool.name) }], isError: true }
				}
				await api.memo(
					ACTION_MEMO,
					{ awaits: "result", name: tool.name, mcp_server_name: "", input },
					context,
				)
				return { kind: "sleep", signals: [CustomToolResultSignal.key(ANSWER)], checkpoint: input }
			},
		})),
	})

export interface ParkedAction extends ActionMemo {
	readonly tool_use_id: string
	readonly subagent_id?: string
}

/** A subagent call waits on its child; it is parked when the child's input is still in progress. */
const childAtWork = async (pi: Harness, taskId: TaskId, memos: unknown): Promise<boolean> => {
	const child = subagentConversationOf(memos)
	if (child === undefined) {
		return false
	}
	const input = await pi.commit(
		(tx) => tx.submissionByRequest(child, subagentRequestId(taskId)),
		BACKGROUND_CONTEXT,
	)
	return input?.status === "placed"
}

export const parkedActions = async (
	pi: Harness,
	turn: number,
): Promise<ReadonlyArray<ParkedAction> | undefined> => {
	const inspection = await pi.inspect(BACKGROUND_CONTEXT)
	const parked: Array<ParkedAction> = []
	const owners = new Map<ConversationId, string | undefined>()
	const subagentOf = async (conversation: ConversationId) => {
		if (conversation === ROOT_CONVERSATION_ID) {
			return undefined
		}
		if (!owners.has(conversation)) {
			const record = await pi.commit((tx) => tx.conversation(conversation), BACKGROUND_CONTEXT)
			owners.set(
				conversation,
				record?.owner === undefined ? undefined : toolUseId(turn, record.owner.taskId),
			)
		}
		return owners.get(conversation)
	}
	for (const task of inspection.tasks) {
		if (
			task.record.kind === "pi.generation" &&
			(task.state.kind === "running" || task.state.kind === "pending")
		) {
			return undefined
		}
		if (task.record.kind !== "pi.tool") {
			continue
		}
		if (task.record.memos?.[SUBAGENT_MEMO] !== undefined) {
			if (await childAtWork(pi, task.record.id, task.record.memos)) {
				continue
			}
			return undefined
		}
		const memo = readMemo(task.record.memos?.[ACTION_MEMO])
		if (task.state.kind !== "sleeping" || memo._tag === "None") {
			return undefined
		}
		const subagent_id = await subagentOf(task.record.conversationId)
		parked.push({
			tool_use_id: toolUseId(turn, task.record.id),
			...memo.value,
			...(subagent_id === undefined ? {} : { subagent_id }),
		})
	}
	return parked.length === 0
		? undefined
		: parked.toSorted((a, b) => a.tool_use_id.localeCompare(b.tool_use_id))
}

export type ActionAnswer =
	| { readonly type: "confirmation"; readonly allow: boolean; readonly deny_message: string }
	| {
			readonly type: "result"
			readonly text: string
			readonly images?: ReadonlyArray<HarnessImage>
			readonly is_error: boolean
	  }

export const deliverAnswer = async (
	pi: Harness,
	signal: <T>(
		taskId: TaskId,
		token: SignalToken<T>,
		key: string,
		value: T,
	) => Promise<SignalResult>,
	tool_use_id: string,
	answer: ActionAnswer,
): Promise<"delivered" | "gone"> => {
	const call = toolUseOf(tool_use_id)
	if (call === undefined) {
		return "gone"
	}
	const inspection = await pi.inspect(BACKGROUND_CONTEXT)
	const task = inspection.tasks.find(
		(live) => live.record.kind === "pi.tool" && live.record.id === call.task_id,
	)?.record.id
	if (task === undefined) {
		return "gone"
	}
	const delivered =
		answer.type === "confirmation"
			? signal(task, ToolConfirmationSignal, ANSWER, {
					allow: answer.allow,
					deny_message: answer.deny_message,
				})
			: signal(task, CustomToolResultSignal, ANSWER, {
					text: answer.text,
					is_error: answer.is_error,
					...(hasImages(answer.images)
						? { images: answer.images.map(({ media_type, data }) => ({ media_type, data })) }
						: {}),
				})
	return delivered.then((result) =>
		result === "delivered" || result === "duplicate" ? "delivered" : "gone",
	)
}
