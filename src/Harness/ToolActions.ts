import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { BUILTIN_TOOL_SERVER, builtinPermission } from "../Protocol/BuiltinTools.ts"
import {
	MAX_ACTION_INPUT_JSON_LENGTH,
	MAX_TOOL_RESULT_TEXT_LENGTH,
	MAX_TOOL_INPUT_JSON_LENGTH,
	PermissionSource,
	ResourceId,
	ToolAnnotations,
	ToolTitle,
	UNATTENDED_APPROVAL_REFUSAL,
	UNATTENDED_RESULT_REFUSAL,
} from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { TOOL_IMAGE_METADATA_CHARS } from "../Protocol/ImageInput.ts"
import { APPROVAL_AUTHORIZATION_CHANGED, ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import {
	boundToolEvents,
	toolUseDisplay,
	toolUseId,
	toolUseOf,
	turnCalls,
} from "../Protocol/ToolEventBounds.ts"
import type { ToolDisplay, TranscriptToolResult, TurnCalls } from "../Protocol/ToolEventBounds.ts"
import type { ToolEvent } from "../Protocol/SessionFields.ts"
import { MAX_TOOL_CALLS_PER_TURN } from "../Protocol/Limits.ts"
import { PositiveInt, TextBlock } from "../Protocol/ProtocolSchemas.ts"
import * as Hex from "effect/encoding/Hex"
import * as Schema from "effect/Schema"
import { HarnessActionAnswer, turnOperationId } from "./TurnContract.ts"
import type { HarnessAnswerRefused, HarnessParkedCall, HarnessTurnRequest } from "./TurnContract.ts"
import { SCRIPT_LIMITS } from "../Workspace/CodeModeLimits.ts"
import { workspaceOutputLimits } from "../Workspace/Tools.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/Tools.ts"
import { McpContent, mcpFailureText } from "../Pi/PiMcpTypes.ts"
import {
	boundedToolImages,
	harnessToolImages,
	interleaveToolImages,
	MAX_HARNESS_TOOL_IMAGE_CHARS,
} from "./HarnessTools.ts"
import type { HarnessToolOutcome, HarnessToolResult } from "./HarnessTools.ts"
import {
	confirmLegacyActionEvents,
	isLegacyActionRow,
	legacyDisclosureUnavailableError,
} from "../LegacyDiscovery/index.ts"
import type { ProjectLegacyDiscovery } from "../LegacyDiscovery/index.ts"
import type { PublishedToolResult } from "./McpToolResult.ts"
import { readHarnessRecord } from "./StoredHarnessRecord.ts"

type Storage = WorkerObjectState["storage"]
type ActionStorage = Pick<Storage, "sync" | "transactionSync"> & {
	readonly kv: Pick<Storage["kv"], "get" | "put">
}

export type ManagedToolResult = HarnessToolResult & {
	readonly preface?: ReadonlyArray<TextBlock>
	readonly published?: PublishedToolResult
	readonly truncated?: true
	readonly unconfirmed?: true
}
type CommitToolResult = () => ManagedToolResult
type PausedToolResult = { readonly kind: "paused"; readonly action: HarnessParkedCall }
type RunningResult =
	| { readonly kind: "finished"; readonly captured: CapturedResult }
	| PausedToolResult
const isPausedToolResult = (
	value: ManagedToolResult | PausedToolResult,
): value is PausedToolResult => "kind" in value && value.kind === "paused"

export interface ManagedTool extends ToolDisplay {
	readonly name: string
	readonly server: string
	readonly awaits: HarnessParkedCall["awaits"] | null
	readonly resumable?: true
	readonly authorization?: ToolAuthorization | null
	readonly execute?: (
		arguments_: Schema.JsonObject,
		signal: AbortSignal,
		taskId: number,
		authorization?: ToolAuthorization,
	) => Promise<ManagedToolResult | CommitToolResult | PausedToolResult>
}

type ToolTarget = ManagedTool & { readonly workspace?: true }

const unattendedBlock = (request: HarnessTurnRequest, awaits: ManagedTool["awaits"]) => {
	if (
		awaits === "confirmation" &&
		request.unattended !== undefined &&
		request.unattended.approvals !== "wait"
	) {
		return UNATTENDED_APPROVAL_REFUSAL
	}
	if (awaits === "result" && request.unattended?.custom_tools === "refuse") {
		return UNATTENDED_RESULT_REFUSAL
	}
	return undefined
}

const Action = {
	operation: Schema.String,
	providerName: Schema.String,
	tool: Schema.Struct({
		name: Schema.String,
		server: Schema.String,
		awaits: Schema.NullOr(Schema.Literals(["confirmation", "result"])),
		workspace: Schema.optionalKey(Schema.Literal(true)),
		inlineImages: Schema.optionalKey(Schema.Literal(true)),
		resumable: Schema.optionalKey(Schema.Literal(true)),
		visibility: Schema.optionalKey(Schema.Literal("private")),
		title: Schema.optionalKey(ToolTitle),
		annotations: Schema.optionalKey(ToolAnnotations),
		permissionSource: Schema.optionalKey(PermissionSource),
	}),
	input: Schema.JsonObject,
	inputHash: Schema.optionalKey(Schema.String),
	answer: Schema.optionalKey(HarnessActionAnswer),
	authorization: Schema.optionalKey(ToolAuthorization),
}
const CapturedResult = Schema.Struct({
	result: Schema.Struct({
		content: Schema.mutable(Schema.Array(McpContent)),
		isError: Schema.Boolean,
		structuredOutput: Schema.optionalKey(Schema.Json),
		unconfirmed: Schema.optionalKey(Schema.Literal(true)),
	}),
	truncated: Schema.optionalKey(Schema.Literal(true)),
	published: Schema.optionalKey(
		Schema.Struct({
			content: Schema.Array(TextBlock),
			truncated: Schema.optionalKey(Schema.Literal(true)),
		}),
	),
})
type CapturedResult = typeof CapturedResult.Type

export const HarnessActionRow = Schema.Union([
	Schema.Struct({ ...Action, state: Schema.Literal("pending") }),
	Schema.Struct({ ...Action, state: Schema.Literal("running") }),
	Schema.Struct({ ...Action, ...CapturedResult.fields, state: Schema.Literal("finished") }),
])
type ActionRow = typeof HarnessActionRow.Type
export const HarnessActionSubagentId = ResourceId
const readActionRow = readHarnessRecord(HarnessActionRow)
const readActionSubagent = readHarnessRecord(HarnessActionSubagentId)
const readTaskSlot = readHarnessRecord(PositiveInt)

export const toolError = (text: string) => ({
	content: [{ type: "text" as const, text }],
	isError: true,
})

const toolResult = (
	result: HarnessToolResult,
	truncated?: true,
): Extract<HarnessToolOutcome, { kind: "result" }> => ({
	kind: "result",
	result,
	...(truncated === undefined ? {} : { truncated }),
})

const unknownResult = (remote = false): ManagedToolResult => {
	const message = "The tool was already attempted. Its result is unavailable."
	return remote
		? {
				...toolError(mcpFailureText({ message, unconfirmed: true })),
				unconfirmed: true,
			}
		: toolError(message)
}

const actionKey = (id: string) => `harness-action:${id}`
const actionSubagentKey = (id: string) => `harness-action-subagent:${id}`
const nextTaskKey = (operation: string) => `harness-next-task:${operation}`
const reservationKey = (operation: string, providerCallId: string, visibility?: "private") =>
	`harness-tool:${JSON.stringify(
		visibility === "private"
			? [operation, providerCallId, visibility]
			: [operation, providerCallId],
	)}`
// Checkfu's own tools, such as codemode, have no MCP server and keep their names in events.
const sameAuthorization = (
	a: ToolAuthorization | undefined,
	b: ToolAuthorization | null | undefined,
): boolean => {
	if (a === undefined && b === undefined) {
		return true
	}
	if (a === undefined || b === undefined || b === null) {
		return false
	}
	return (
		a.vaultId === b.vaultId &&
		a.credentialId === b.credentialId &&
		a.url === b.url &&
		a.generation === b.generation
	)
}

const isMcpTool = (tool: { readonly server: string; readonly workspace?: true }) =>
	tool.workspace !== true && tool.server !== ""
const validActionName = Schema.is(ResourceId)
const isJsonObject = Schema.is(Schema.JsonObject)
const encoder = new TextEncoder()
const hashInput = async (input: string) =>
	Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(input))))

export const makeHarnessToolActions = (
	storage: ActionStorage,
	isCancelled: (operation: string) => boolean,
	callsFor: (turn: number) => TurnCalls,
	inlineImages: (request: HarnessTurnRequest) => boolean = () => false,
	onToolLimit?: (request: HarnessTurnRequest) => void,
) => {
	const { kv } = storage
	const action = (id: string) => {
		const row = readActionRow(kv, actionKey(id))
		const slot = toolUseOf(id)
		if (
			row !== undefined &&
			(slot === undefined ||
				turnOperationId(slot.turn) !== row.operation ||
				(row.answer !== undefined && row.answer.type !== row.tool.awaits))
		) {
			throw new Error("A durable harness action has inconsistent ownership or answer kind.")
		}
		return row
	}
	const save = (id: string, row: ActionRow) => kv.put(actionKey(id), row)
	const executing = new Map<string, Promise<RunningResult>>()
	const finish = (
		id: string,
		row: ActionRow,
		output: ManagedToolResult,
		alreadyTruncated?: true,
		imageRoom = row.tool.inlineImages === true ? MAX_HARNESS_TOOL_IMAGE_CHARS : 0,
	): CapturedResult => {
		const parts = output.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
		const text = parts.join("\n")
		const limit = row.tool.workspace
			? workspaceOutputLimits(row.tool.name).maxBytes
			: MAX_TOOL_RESULT_TEXT_LENGTH
		const bounded = truncateText(text, limit)
		const retained = boundedToolImages(output.content, imageRoom).retained
		// Structured MCP output is replayed only for nested script calls.
		const structuredOutput = row.tool.visibility === "private" ? output.structuredOutput : undefined
		const fitsStructuredOutput =
			structuredOutput !== undefined &&
			encoder.encode(JSON.stringify(structuredOutput)).length <= SCRIPT_LIMITS.resultBytes
		const answer =
			retained.length === 0
				? [{ type: "text" as const, text: bounded }]
				: interleaveToolImages(output.content, retained, bounded.length)
		const preface = output.preface ?? []
		const captured: CapturedResult = {
			result: {
				content:
					preface.length === 0
						? answer
						: [...preface, ...answer.filter((part) => part.type !== "text" || part.text !== "")],
				isError: output.isError,
				...(output.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(fitsStructuredOutput ? { structuredOutput } : {}),
			},
			...(!alreadyTruncated &&
			output.truncated !== true &&
			bounded.length === text.length &&
			parts.length + retained.length === output.content.length
				? {}
				: { truncated: true }),
			...(output.published === undefined ? {} : { published: output.published }),
		}
		save(id, { ...row, state: "finished", ...captured })
		return captured
	}

	// A policy refusal uses a trace slot without reserving permission to execute.
	const reserve = (
		request: HarnessTurnRequest,
		providerCallId: string,
		blocked: boolean,
		visibility?: "private",
	) => {
		if (isCancelled(request.operationId)) {
			return undefined
		}
		const key = reservationKey(request.operationId, providerCallId, visibility)
		const existing = readTaskSlot(kv, key)
		if (existing !== undefined) {
			return { taskId: existing, fresh: false }
		}
		const nextKey = nextTaskKey(request.operationId)
		const taskId = (readTaskSlot(kv, nextKey) ?? 0) + 1
		const calls = callsFor(request.turn)
		if (blocked && taskId > MAX_TOOL_CALLS_PER_TURN) {
			return undefined
		}
		if (
			calls.admitted().includes(taskId) ||
			action(toolUseId(request.turn, taskId)) !== undefined
		) {
			throw new Error("The durable harness tool counter tried to reuse a task slot.")
		}
		if (!blocked && !calls.admit(taskId)) {
			onToolLimit?.(request)
			return undefined
		}
		kv.put(nextKey, taskId)
		kv.put(key, taskId)
		return { taskId, fresh: true }
	}

	const restoreWorkspace = (
		request: HarnessTurnRequest,
		taskId: number,
		call: WorkspaceToolCall,
		output: WorkspaceToolResult,
		truncated?: true,
	) =>
		storage.transactionSync(() => {
			const id = toolUseId(request.turn, taskId)
			if (
				action(id) !== undefined ||
				readTaskSlot(kv, reservationKey(request.operationId, call.id)) !== taskId ||
				!isJsonObject(call.arguments)
			) {
				return
			}
			finish(
				id,
				{
					state: "running",
					operation: request.operationId,
					providerName: call.name,
					tool: {
						name: call.name,
						server: "",
						awaits: null,
						workspace: true,
						...(inlineImages(request) ? { inlineImages: true } : {}),
					},
					input: call.arguments,
				},
				output,
				truncated,
			)
		})

	const answerTarget = (id: string, type: (typeof HarnessActionAnswer.Type)["type"]) => {
		const row = action(id)
		return row?.tool.awaits === type && !isCancelled(row.operation) ? row : undefined
	}

	// The turn coordinator records delivery and the previous event receipt together.
	const answerCall = (
		id: string,
		answer: typeof HarnessActionAnswer.Type,
		validate?: () => HarnessAnswerRefused | undefined,
	): "delivered" | "gone" | HarnessAnswerRefused => {
		const row = answerTarget(id, answer.type)
		if (row === undefined) {
			return "gone"
		}
		if (row.answer !== undefined) {
			return JSON.stringify(row.answer) === JSON.stringify(answer) ? "delivered" : "gone"
		}
		if (row.state !== "pending") {
			return "gone"
		}
		const refusal = validate?.()
		if (refusal !== undefined) {
			return refusal
		}
		save(id, { ...row, answer })
		return "delivered"
	}

	const awaitsResult = (id: string): boolean => {
		const row = answerTarget(id, "result")
		return row?.state === "pending" && row.answer === undefined
	}

	const ownerToolImageRoom = (request: HarnessTurnRequest): number => {
		let room = MAX_HARNESS_TOOL_IMAGE_CHARS
		for (const task of callsFor(request.turn).admitted()) {
			const row = action(toolUseId(request.turn, task))
			if (row?.operation !== request.operationId || row.answer?.type !== "result") {
				continue
			}
			for (const image of row.answer.images ?? []) {
				room -= image.data.length + TOOL_IMAGE_METADATA_CHARS
			}
		}
		return Math.max(0, room)
	}
	const ready = (id: string): boolean => action(id)?.answer !== undefined

	const invoke = async (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
		target: ToolTarget,
		signal: AbortSignal,
		visibility?: "private",
		subagentId?: string,
	): Promise<HarnessToolOutcome> => {
		if (subagentId !== undefined && !validActionName(subagentId)) {
			return toolResult(toolError("Invalid subagent identifier."))
		}
		const permission =
			target.workspace === true ? builtinPermission(request.builtins, target.name) : "allow"
		if (permission === null) {
			return toolResult(toolError("This built-in tool is disabled."))
		}
		const tool =
			permission === "ask"
				? { ...target, server: BUILTIN_TOOL_SERVER, awaits: "confirmation" as const }
				: target
		if (visibility === "private" && tool.awaits !== null) {
			return toolResult(toolError("Scripts can only call tools allowed without approval."))
		}
		const input = call.arguments
		if (!isJsonObject(input)) {
			return toolResult(toolError("Tool arguments must be a JSON object."))
		}
		const serialized = JSON.stringify(input)
		if (
			tool.awaits !== null &&
			(!validActionName(tool.name) || serialized.length > MAX_ACTION_INPUT_JSON_LENGTH)
		) {
			return toolResult(toolError("The tool call is too large to ask a person about."))
		}
		const inputHash =
			tool.awaits === null && serialized.length > MAX_TOOL_INPUT_JSON_LENGTH
				? await hashInput(serialized)
				: undefined
		const blocked = unattendedBlock(request, tool.awaits)
		signal.throwIfAborted()
		const reserved = storage.transactionSync(() => {
			const slot = reserve(request, call.id, blocked !== undefined, visibility)
			if (slot === undefined) {
				return undefined
			}
			const id = toolUseId(request.turn, slot.taskId)
			if (slot.fresh) {
				save(id, {
					state: "pending",
					operation: request.operationId,
					providerName: call.name,
					tool: {
						name: tool.name,
						server: tool.server,
						awaits: tool.awaits,
						...(tool.workspace ? { workspace: true } : {}),
						...(inlineImages(request) ? { inlineImages: true } : {}),
						...(tool.resumable ? { resumable: true } : {}),
						...(visibility === undefined ? {} : { visibility }),
						...(tool.title === undefined ? {} : { title: tool.title }),
						...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
						...(tool.permissionSource === undefined
							? {}
							: { permissionSource: tool.permissionSource }),
					},
					input: inputHash === undefined ? input : {},
					...(inputHash === undefined ? {} : { inputHash }),
					...(tool.awaits !== "confirmation" || !tool.authorization
						? {}
						: { authorization: tool.authorization }),
				})
				if (subagentId !== undefined) {
					kv.put(actionSubagentKey(id), subagentId)
				}
			}
			const row = action(id)
			if (
				row === undefined ||
				row.operation !== request.operationId ||
				row.providerName !== call.name ||
				row.tool.name !== tool.name ||
				row.tool.server !== tool.server ||
				row.tool.awaits !== tool.awaits ||
				row.tool.workspace !== tool.workspace ||
				row.tool.resumable !== tool.resumable ||
				row.tool.visibility !== visibility ||
				readActionSubagent(kv, actionSubagentKey(id)) !== subagentId ||
				(row.inputHash === undefined
					? JSON.stringify(row.input) !== serialized
					: row.inputHash !== inputHash)
			) {
				return undefined
			}
			// Reserve and finish together so no owner can answer a policy refusal
			// if the object restarts before the model receives the result.
			if (blocked !== undefined && row.state === "pending" && row.answer === undefined) {
				const captured = finish(id, row, toolError(blocked))
				return { id, taskId: slot.taskId, row: { ...row, ...captured, state: "finished" as const } }
			}
			return { id, taskId: slot.taskId, row }
		})
		if (reserved === undefined) {
			return toolResult(toolError(blocked ?? "This turn cannot accept the tool call."))
		}
		const { id, taskId, row } = reserved
		if (row.state === "finished") {
			return toolResult(row.result, row.truncated)
		}
		if (blocked !== undefined) {
			return toolResult(toolError(blocked))
		}
		if (row.state === "running") {
			const running = executing.get(id)
			if (running !== undefined) {
				const settled = await running
				return settled.kind === "paused"
					? settled
					: toolResult(settled.captured.result, settled.captured.truncated)
			}
			if (row.tool.resumable !== true) {
				const { result, truncated } = finish(id, row, unknownResult(isMcpTool(row.tool)))
				return toolResult(result, truncated)
			}
		}
		if (row.tool.awaits !== null && row.answer === undefined) {
			const ownerSubagentId = readActionSubagent(kv, actionSubagentKey(id))
			return {
				kind: "paused",
				action: {
					tool_use_id: id,
					awaits: row.tool.awaits,
					name: row.tool.name,
					mcp_server_name: row.tool.server,
					...toolUseDisplay(row.tool),
					input: row.input,
					...(ownerSubagentId === undefined ? {} : { subagent_id: ownerSubagentId }),
				},
			}
		}

		if (row.answer?.type === "result") {
			const output = {
				content: [
					{ type: "text" as const, text: row.answer.text },
					...harnessToolImages(row.answer.images),
				],
				isError: row.answer.is_error,
			}
			// Admission checked the answer. The parked row can predate image support.
			const imageRoom =
				request.harness === "deepseek" ? Number.POSITIVE_INFINITY : MAX_HARNESS_TOOL_IMAGE_CHARS
			const { result, truncated } = finish(id, row, output, undefined, imageRoom)
			return toolResult(result, truncated)
		}
		if (row.answer?.type === "confirmation" && !row.answer.allow) {
			const message = row.answer.deny_message
			const output = toolError(
				message === "" ? "The user denied this call." : `The user denied this call: ${message}`,
			)
			return toolResult(finish(id, row, output).result)
		}
		if (
			row.answer?.type === "confirmation" &&
			!sameAuthorization(row.authorization, tool.authorization)
		) {
			return toolResult(finish(id, row, toolError(APPROVAL_AUTHORIZATION_CHANGED)).result)
		}
		const { execute } = tool
		if (execute === undefined) {
			return toolResult(finish(id, row, toolError("This tool is no longer available.")).result)
		}
		save(id, { ...row, state: "running" })
		const running: Promise<RunningResult> = (async () => {
			await storage.sync()
			signal.throwIfAborted()
			if (isCancelled(request.operationId)) {
				return {
					kind: "finished" as const,
					captured: { result: toolError("The tool was interrupted before it ran.") },
				}
			}
			const authorization = row.answer?.type === "confirmation" ? row.authorization : undefined
			const output = await execute(
				input,
				signal,
				taskId,
				...(authorization === undefined ? [] : [authorization]),
			).catch((error: unknown) => {
				if (signal.aborted || isCancelled(request.operationId)) {
					throw error
				}
				return row.tool.workspace || isMcpTool(row.tool)
					? unknownResult(isMcpTool(row.tool))
					: toolError("The tool could not complete.")
			})
			if (typeof output === "function") {
				// A script's saved values and its completed action must survive or roll back together.
				return {
					kind: "finished" as const,
					captured: storage.transactionSync(() =>
						finish(
							id,
							row,
							signal.aborted || isCancelled(request.operationId) ? unknownResult() : output(),
						),
					),
				}
			}
			if (isPausedToolResult(output)) {
				if (row.tool.resumable !== true) {
					return {
						kind: "finished" as const,
						captured: finish(id, row, toolError("This tool cannot pause for confirmation.")),
					}
				}
				return output
			}
			return { kind: "finished" as const, captured: finish(id, row, output) }
		})().finally(() => executing.delete(id))
		executing.set(id, running)
		const settled = await running
		return settled.kind === "paused"
			? settled
			: toolResult(settled.captured.result, settled.captured.truncated)
	}

	const isOrdinaryDiscoveryResult = (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
	): boolean => {
		const slot = readTaskSlot(kv, reservationKey(request.operationId, call.id))
		const row = slot === undefined ? undefined : action(toolUseId(request.turn, slot))
		return (
			row?.state === "finished" &&
			row.operation === request.operationId &&
			row.providerName === call.name &&
			!isLegacyActionRow(row)
		)
	}

	const confirmLegacyEvents = (
		request: HarnessTurnRequest,
		reported: ReadonlySet<string>,
		project: ProjectLegacyDiscovery | undefined,
		signal: AbortSignal,
	): Promise<ReadonlySet<string>> =>
		confirmLegacyActionEvents(
			request,
			callsFor(request.turn).admitted(),
			toolUseId,
			action,
			reported,
			project,
			signal,
		)

	const events = (
		request: HarnessTurnRequest,
		reported: ReadonlySet<string> = new Set(),
		confirmedLegacy: ReadonlySet<string> = new Set(),
		terminal = true,
	): ReadonlyArray<ToolEvent> => {
		const calls = callsFor(request.turn)
		const admitted = calls.admitted()
		const tasks = new Set(admitted)
		// Refusals use only publication capacity left after real actions, which
		// isn't known while the turn can still resume from an approval.
		if (terminal && request.unattended !== undefined) {
			const last = Math.min(
				readTaskSlot(kv, nextTaskKey(request.operationId)) ?? 0,
				MAX_TOOL_CALLS_PER_TURN,
			)
			for (let taskId = 1; taskId <= last; taskId++) {
				if (tasks.has(taskId)) {
					continue
				}
				const row = action(toolUseId(request.turn, taskId))
				if (
					row?.state === "finished" &&
					row.answer === undefined &&
					unattendedBlock(request, row.tool.awaits) !== undefined
				) {
					tasks.add(taskId)
				}
			}
		}
		const traced = [...tasks].sort((left, right) => left - right)
		// Previously published calls retain their place in the shared text budget.
		const slots = new Map(traced.map((taskId) => [toolUseId(request.turn, taskId), taskId]))
		const ordered = [
			...Array.from(reported).flatMap((id) => {
				const task = slots.get(id)
				return task === undefined ? [] : [task]
			}),
			...traced.filter((taskId) => !reported.has(toolUseId(request.turn, taskId))),
		]
		const projected = turnCalls()
		for (const taskId of admitted) {
			projected.admit(taskId)
		}
		const bounds = boundToolEvents(
			request.turn,
			(name) => {
				const row = action(name)
				return row === undefined || row.tool.server === ""
					? undefined
					: {
							server: row.tool.server,
							tool: row.tool.name,
							permission: row.tool.awaits === "confirmation" ? "ask" : "allow",
							...(row.tool.title === undefined ? {} : { title: row.tool.title }),
							...(row.tool.annotations === undefined ? {} : { annotations: row.tool.annotations }),
							...(row.tool.permissionSource === undefined
								? {}
								: { permissionSource: row.tool.permissionSource }),
						}
			},
			projected,
		)
		const refusals: Array<TranscriptToolResult> = []
		for (const taskId of ordered) {
			const id = toolUseId(request.turn, taskId)
			const row = action(id)
			if (row?.state !== "finished" || row.tool.visibility === "private") {
				continue
			}
			// An unattended rejection has no public request for an owner response.
			const blocked =
				row.answer === undefined && unattendedBlock(request, row.tool.awaits) !== undefined
			if (row.tool.awaits === "result" && !blocked) {
				continue
			}
			const ownerSubagentId = readActionSubagent(kv, actionSubagentKey(id))
			bounds.use({
				id,
				name: row.tool.server === "" ? row.tool.name : id,
				input: row.input,
				...(row.inputHash === undefined ? {} : { truncated: true }),
				...(ownerSubagentId === undefined ? {} : { subagent_id: ownerSubagentId }),
			})
			const withheld =
				!reported.has(id) &&
				!confirmedLegacy.has(id) &&
				!row.result.isError &&
				isLegacyActionRow(row)
			const truncated = withheld
				? undefined
				: row.published === undefined
					? row.truncated
					: row.published.truncated
			const result: TranscriptToolResult = {
				id,
				task_id: taskId,
				content: withheld
					? legacyDisclosureUnavailableError().content
					: (row.published?.content ??
						row.result.content.flatMap((part) => (part.type === "text" ? [part] : []))),
				is_error: withheld || row.result.isError,
				...(row.result.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(truncated ? { truncated: true } : {}),
				...(blocked || (row.answer?.type === "confirmation" && !row.answer.allow)
					? { rejected: "blocked" as const }
					: {}),
				...(row.tool.awaits === "confirmation" && !blocked ? { use_published: true } : {}),
			}
			if (blocked) {
				refusals.push(result)
			} else {
				bounds.result(result)
			}
		}
		// Use slots preserve transcript order. Fill the remaining text budget
		// after reserving the text of executed tools and their results.
		for (const refusal of refusals) {
			bounds.result(refusal)
		}
		return bounds.events()
	}
	const recoverInterrupted = async (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
		scope: "active" | "history" = "active",
	): Promise<Extract<HarnessToolOutcome, { kind: "result" }> | undefined> => {
		const serialized = JSON.stringify(call.arguments)
		const inputHash =
			serialized.length > MAX_TOOL_INPUT_JSON_LENGTH ? await hashInput(serialized) : undefined
		signal.throwIfAborted()
		return storage.transactionSync(() => {
			if (isCancelled(request.operationId)) {
				return undefined
			}
			const slot = readTaskSlot(kv, reservationKey(request.operationId, call.id))
			if (slot === undefined) {
				return undefined
			}
			const id = toolUseId(request.turn, slot)
			const row = action(id)
			if (
				row === undefined ||
				row.operation !== request.operationId ||
				row.providerName !== call.name ||
				row.tool.visibility === "private" ||
				(row.inputHash === undefined
					? JSON.stringify(row.input) !== serialized
					: row.inputHash !== inputHash)
			) {
				return undefined
			}
			if (row.state === "finished") {
				return toolResult(row.result, row.truncated)
			}
			if (
				scope === "history" ||
				row.state !== "running" ||
				executing.has(id) ||
				row.tool.resumable === true
			) {
				return undefined
			}
			const { result, truncated } = finish(id, row, unknownResult(isMcpTool(row.tool)))
			return toolResult(result, truncated)
		})
	}
	const finishedAction = (request: HarnessTurnRequest, call: string) => {
		const slot = readTaskSlot(kv, reservationKey(request.operationId, call))
		const row = slot === undefined ? undefined : action(toolUseId(request.turn, slot))
		return row?.state === "finished" && row.operation === request.operationId ? row : undefined
	}
	const stepToolImages = (request: HarnessTurnRequest, calls: ReadonlyArray<string>) => {
		type Captured = { readonly id: string; readonly parts: WorkspaceToolResult["content"] }
		const owner: Array<Captured> = []
		const other: Array<Captured> = []
		for (const id of calls.toReversed()) {
			const row = finishedAction(request, id)
			if (row === undefined) {
				continue
			}
			const group = row.answer?.type === "result" ? owner : other
			group.push({ id, parts: row.result.content })
		}
		// The turn reserves image space for accepted owner answers before automatic results.
		const projected = new Map<
			string,
			{ content: WorkspaceToolResult["content"]; truncated: boolean }
		>()
		let room = MAX_HARNESS_TOOL_IMAGE_CHARS
		for (const { id, parts } of [...owner, ...other]) {
			const count = parts.filter(({ type }) => type === "image").length
			if (count === 0) {
				continue
			}
			const selected = boundedToolImages(parts, room)
			room = selected.room
			projected.set(id, {
				content: interleaveToolImages(parts, selected.retained),
				truncated: selected.retained.length !== count,
			})
		}
		return projected
	}
	const ownsResumableCall = (request: HarnessTurnRequest, taskId: number): boolean => {
		const row = action(toolUseId(request.turn, taskId))
		return (
			row?.state === "running" &&
			row.tool.resumable === true &&
			row.operation === request.operationId &&
			!isCancelled(request.operationId)
		)
	}
	return {
		invoke,
		restoreWorkspace,
		answerCall,
		awaitsResult,
		ownerToolImageRoom,
		ready,
		events,
		stepToolImages,
		ownsResumableCall,
		recoverInterrupted,
		isOrdinaryDiscoveryResult,
		confirmLegacyEvents,
	}
}
