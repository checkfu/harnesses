import type { AssistantMessage, Context, Message, Tool, ToolCall } from "@earendil-works/pi-ai"
import { clampThinkingLevel } from "@earendil-works/pi-ai/models"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { ModelUsage, addModelUsage } from "../Protocol/ProtocolSchemas.ts"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { capOutputTokens } from "../Pi/PiContextBudget.ts"
import { recordModelRequests } from "../Pi/PiModelUsage.ts"
import { BUILTIN_TOOL_NAMES, builtinPermission } from "../Protocol/BuiltinTools.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/Limits.ts"
import type { AgentEffort } from "../Protocol/ModelEffort.ts"
import type { SubagentAgent, Subagents } from "../Protocol/Subagents.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { toolUseId } from "../Protocol/ToolEventBounds.ts"
import type { ProviderRuntimeConfig } from "../Providers/Catalog.ts"
import type { ProviderCredentials } from "../Providers/Credentials.ts"
import { providerFailureOf } from "../Providers/ProviderFailures.ts"
import { createProviderModels, modelPriceEvidence } from "../Providers/Runtime.ts"
import { resolveCustomManagedModel } from "./AgentHarnessAdmission.ts"
import { modelToolContent, modelToolText } from "./HarnessTools.ts"
import type { HarnessToolDeclaration, HarnessToolHost } from "./HarnessTools.ts"
import { MODEL_SPEND_REFUSAL_MESSAGE } from "./ProviderModelUsage.ts"
import type { ProviderUsageRecorder } from "./ProviderUsageReceipts.ts"
import { readHarnessRecord } from "./StoredHarnessRecord.ts"
import {
	MAX_SUBAGENT_TOOL_ROUNDS,
	SUBAGENT_AGENT_DESCRIPTION,
	SUBAGENT_EMPTY_ANSWER_ERROR,
	SUBAGENT_TASK_DESCRIPTION,
	SUBAGENT_TOOL_DESCRIPTION,
	SUBAGENT_TOOL_NAME,
	SUBAGENT_UNAVAILABLE_ERROR,
	resolveListedSubagent,
	stripSubagentRosterContext,
	subagentConcurrencyRefusal,
	subagentStoppedError,
	withSubagentNote,
} from "./SubagentPrompt.ts"
import { toolError } from "./ToolActions.ts"
import type { ManagedToolResult, makeHarnessToolActions } from "./ToolActions.ts"
import { TOOL_LIMIT_MESSAGE } from "./ToolLimit.ts"
import type { HarnessParkedCall, HarnessTurnRequest } from "./TurnContract.ts"

const SUBAGENT_STATE_PREFIX = "subagent-state:"
const SUBAGENT_USAGE_PREFIX = "subagent-usage:"

const subagentStateKey = (operationId: string, parentToolUseId: string): string =>
	`${SUBAGENT_STATE_PREFIX}${operationId}:${parentToolUseId}`

const subagentOperationStatePrefix = (operationId: string): string =>
	`${SUBAGENT_STATE_PREFIX}${operationId}:`

const subagentUsageKey = (operationId: string): string => `${SUBAGENT_USAGE_PREFIX}${operationId}`

const SubagentArgs = Schema.Struct({
	task: Schema.String,
	agent: Schema.optionalKey(Schema.String),
})
const decodeSubagentArgs = Schema.decodeUnknownOption(SubagentArgs)

const SubagentPendingToolCall = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	arguments: Schema.JsonObject,
	actionCallId: Schema.String,
	argumentsError: Schema.optionalKey(Schema.String),
})
type SubagentPendingToolCall = typeof SubagentPendingToolCall.Type

const SubagentToolContentPart = Schema.Union([
	Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
	Schema.Struct({
		type: Schema.Literal("image"),
		data: Schema.String,
		mimeType: Schema.String,
	}),
])

const SubagentAssistantContentBlock = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("text"),
		text: Schema.String,
		textSignature: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		type: Schema.Literal("thinking"),
		thinking: Schema.String,
		thinkingSignature: Schema.optionalKey(Schema.String),
		redacted: Schema.optionalKey(Schema.Boolean),
	}),
	Schema.Struct({
		type: Schema.Literal("toolCall"),
		id: Schema.String,
		name: Schema.String,
		arguments: Schema.JsonObject,
		thoughtSignature: Schema.optionalKey(Schema.String),
		namespace: Schema.optionalKey(Schema.String),
	}),
])

const SubagentUsageSnapshot = Schema.Struct({
	input: Schema.Finite,
	output: Schema.Finite,
	cacheRead: Schema.Finite,
	cacheWrite: Schema.Finite,
	totalTokens: Schema.Finite,
	cost: Schema.Struct({
		input: Schema.Finite,
		output: Schema.Finite,
		cacheRead: Schema.Finite,
		cacheWrite: Schema.Finite,
		total: Schema.Finite,
	}),
})

const SubagentStopReason = Schema.Literals([
	"pending",
	"stop",
	"length",
	"toolUse",
	"error",
	"aborted",
	"deferred",
])

const SubagentPersistedMessage = Schema.Union([
	Schema.Struct({
		role: Schema.Literal("user"),
		content: Schema.String,
		timestamp: Schema.Finite,
	}),
	Schema.Struct({
		role: Schema.Literal("assistant"),
		content: Schema.Array(SubagentAssistantContentBlock),
		api: Schema.String,
		provider: Schema.String,
		model: Schema.String,
		responseModel: Schema.optionalKey(Schema.String),
		responseId: Schema.optionalKey(Schema.String),
		usage: SubagentUsageSnapshot,
		stopReason: SubagentStopReason,
		timestamp: Schema.Finite,
	}),
	Schema.Struct({
		role: Schema.Literal("toolResult"),
		toolCallId: Schema.String,
		toolName: Schema.String,
		content: Schema.Array(SubagentToolContentPart),
		isError: Schema.Boolean,
		timestamp: Schema.Finite,
	}),
])
type SubagentPersistedMessage = typeof SubagentPersistedMessage.Type

const SubagentCompletedToolResult = Schema.Struct({
	toolCallId: Schema.String,
	toolName: Schema.String,
	content: Schema.Array(SubagentToolContentPart),
	isError: Schema.Boolean,
	timestamp: Schema.Finite,
})
type SubagentCompletedToolResult = typeof SubagentCompletedToolResult.Type

export const SubagentStateRecord = Schema.Struct({
	round: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	messages: Schema.Array(SubagentPersistedMessage),
	pendingCalls: Schema.Array(SubagentPendingToolCall),
	completedResults: Schema.Array(SubagentCompletedToolResult),
})
type SubagentStateRecord = typeof SubagentStateRecord.Type

const readSubagentState = readHarnessRecord(SubagentStateRecord)
const readSubagentUsage = readHarnessRecord(ModelUsage)
const isJsonObject = Schema.is(Schema.JsonObject)
const BUILTIN_TOOL_NAME_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES)

const subagentToolDeclaration: HarnessToolDeclaration = {
	name: SUBAGENT_TOOL_NAME,
	description: SUBAGENT_TOOL_DESCRIPTION,
	parameters: {
		type: "object",
		properties: {
			task: { type: "string", description: SUBAGENT_TASK_DESCRIPTION },
			agent: { type: "string", description: SUBAGENT_AGENT_DESCRIPTION },
		},
		required: ["task"],
	},
	parallel: true,
}

type DurableStorage = WorkerObjectState["storage"]
export type SubagentStorage = Pick<DurableStorage, "sync" | "transactionSync"> & {
	readonly kv: Pick<DurableStorage["kv"], "get" | "put" | "delete"> & {
		readonly list?: DurableStorage["kv"]["list"]
	}
}

export const hasModelUsage = (usage: ModelUsage | undefined): usage is ModelUsage =>
	usage !== undefined &&
	(usage.input_tokens > 0 ||
		usage.output_tokens > 0 ||
		(usage.cache_read_input_tokens ?? 0) > 0 ||
		(usage.cache_creation_input_tokens ?? 0) > 0)

export interface SubagentUsageTracker {
	readonly add: (operationId: string, usage: ModelUsage) => void
	readonly read: (operationId: string) => ModelUsage | undefined
	readonly clear: (operationId: string) => void
}

export const clearSubagentOperationState = (
	storage: Pick<SubagentStorage, "kv">,
	operationId: string,
): void => {
	storage.kv.delete(subagentUsageKey(operationId))
	if (typeof storage.kv.list === "function") {
		const prefix = subagentOperationStatePrefix(operationId)
		for (const [key] of storage.kv.list({ prefix })) {
			storage.kv.delete(key)
		}
	}
}

export const makeSubagentUsageTracker = (
	storage: Pick<SubagentStorage, "transactionSync"> & {
		readonly kv: Pick<SubagentStorage["kv"], "get" | "put" | "delete">
	},
): SubagentUsageTracker => {
	const read = (operationId: string) => readSubagentUsage(storage.kv, subagentUsageKey(operationId))
	const add = (operationId: string, usage: ModelUsage) => {
		if (!hasModelUsage(usage)) {
			return
		}
		storage.transactionSync(() => {
			const existing = read(operationId)
			storage.kv.put(
				subagentUsageKey(operationId),
				existing === undefined ? usage : addModelUsage(existing, usage),
			)
		})
	}
	const clear = (operationId: string) => {
		storage.kv.delete(subagentUsageKey(operationId))
	}
	return { add, read, clear }
}

const safeTokenCount = (value: number | undefined): number =>
	value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : 0

const assistantMessageUsage = (message: AssistantMessage): ModelUsage => {
	const cacheRead = safeTokenCount(message.usage.cacheRead)
	const cacheWrite = safeTokenCount(message.usage.cacheWrite)
	return {
		input_tokens: safeTokenCount(message.usage.input),
		output_tokens: safeTokenCount(message.usage.output),
		...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
		...(cacheWrite > 0 ? { cache_creation_input_tokens: cacheWrite } : {}),
	}
}

const serializeMessages = (
	messages: ReadonlyArray<Message>,
): ReadonlyArray<SubagentPersistedMessage> => {
	const result: Array<SubagentPersistedMessage> = []
	for (const message of messages) {
		if (message.role === "user") {
			const content =
				typeof message.content === "string"
					? message.content
					: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
			result.push({ role: "user", content, timestamp: message.timestamp })
		} else if (message.role === "assistant") {
			const content: Array<typeof SubagentAssistantContentBlock.Type> = []
			for (const block of message.content) {
				if (block.type === "text") {
					content.push({
						type: "text",
						text: block.text,
						...(block.textSignature === undefined ? {} : { textSignature: block.textSignature }),
					})
				} else if (block.type === "thinking") {
					content.push({
						type: "thinking",
						thinking: block.thinking,
						...(block.thinkingSignature === undefined
							? {}
							: { thinkingSignature: block.thinkingSignature }),
						...(block.redacted === undefined ? {} : { redacted: block.redacted }),
					})
				} else if (block.type === "toolCall") {
					content.push({
						type: "toolCall",
						id: block.id,
						name: block.name,
						arguments: isJsonObject(block.arguments) ? block.arguments : {},
						...(block.thoughtSignature === undefined
							? {}
							: { thoughtSignature: block.thoughtSignature }),
						...(block.namespace === undefined ? {} : { namespace: block.namespace }),
					})
				}
			}
			result.push({
				role: "assistant",
				content,
				api: message.api,
				provider: message.provider,
				model: message.model,
				...(message.responseModel === undefined ? {} : { responseModel: message.responseModel }),
				...(message.responseId === undefined ? {} : { responseId: message.responseId }),
				usage: {
					input: message.usage.input,
					output: message.usage.output,
					cacheRead: message.usage.cacheRead,
					cacheWrite: message.usage.cacheWrite,
					totalTokens: message.usage.totalTokens,
					cost: {
						input: message.usage.cost.input,
						output: message.usage.cost.output,
						cacheRead: message.usage.cost.cacheRead,
						cacheWrite: message.usage.cost.cacheWrite,
						total: message.usage.cost.total,
					},
				},
				stopReason: message.stopReason,
				timestamp: message.timestamp,
			})
		} else if (message.role === "toolResult") {
			result.push({
				role: "toolResult",
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				content: message.content.map((part) =>
					part.type === "text"
						? { type: "text" as const, text: part.text }
						: { type: "image" as const, data: part.data, mimeType: part.mimeType },
				),
				isError: message.isError,
				timestamp: message.timestamp,
			})
		}
	}
	return result
}

const restoreMessages = (saved: ReadonlyArray<SubagentPersistedMessage>): Array<Message> =>
	saved.map((message): Message => {
		if (message.role === "user") {
			return { role: "user", content: message.content, timestamp: message.timestamp }
		}
		if (message.role === "assistant") {
			return {
				role: "assistant",
				content: message.content.map((block) =>
					block.type === "toolCall"
						? { ...block, arguments: structuredClone(block.arguments) }
						: { ...block },
				),
				api: message.api,
				provider: message.provider,
				model: message.model,
				...(message.responseModel === undefined ? {} : { responseModel: message.responseModel }),
				...(message.responseId === undefined ? {} : { responseId: message.responseId }),
				usage: {
					input: message.usage.input,
					output: message.usage.output,
					cacheRead: message.usage.cacheRead,
					cacheWrite: message.usage.cacheWrite,
					totalTokens: message.usage.totalTokens,
					cost: { ...message.usage.cost },
				},
				stopReason: message.stopReason,
				timestamp: message.timestamp,
			}
		}
		return {
			role: "toolResult",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: message.content.map((part) => ({ ...part })),
			isError: message.isError,
			timestamp: message.timestamp,
		}
	})

interface ResolvedChildTarget {
	readonly provider: string
	readonly modelId: string
	readonly modelCredentialId?: string
	readonly instructions: string
	readonly effort?: AgentEffort
	readonly listed?: SubagentAgent
}

const resolveChildTarget = (
	request: HarnessTurnRequest,
	config: Subagents,
	agentName: string | undefined,
	providerConfig: ProviderRuntimeConfig,
	readRequest?: (operationId: string) => HarnessTurnRequest | undefined,
):
	| { readonly ok: true; readonly target: ResolvedChildTarget }
	| { readonly ok: false; readonly error: string } => {
	const listedResult = resolveListedSubagent(config, agentName)
	if (!listedResult.ok) {
		return listedResult
	}
	const { listed } = listedResult
	if (listed !== undefined) {
		let provider = listed.provider
		let modelId = listed.modelId
		if (provider === "custom") {
			const managed = resolveCustomManagedModel(modelId, providerConfig.customProviders)
			if (managed === null) {
				return {
					ok: false,
					error: `Subagent "${listed.name}" uses an external custom model, which cannot run as a subagent.`,
				}
			}
			provider = managed.provider
			modelId = managed.id
		}
		return {
			ok: true,
			target: {
				provider,
				modelId,
				instructions: withSubagentNote(listed.system),
				listed,
				...(listed.modelCredentialId === undefined
					? {}
					: { modelCredentialId: listed.modelCredentialId }),
				...(listed.effort === undefined ? {} : { effort: listed.effort }),
			},
		}
	}
	let provider = request.provider
	let modelId = request.modelId
	if (provider === "custom") {
		const managed = resolveCustomManagedModel(modelId, providerConfig.customProviders)
		if (managed === null) {
			const names = (config.agents ?? []).map(({ name }) => name)
			return {
				ok: false,
				error:
					names.length === 0
						? "Copy-of-self subagents require a catalog model; this session uses an external custom model."
						: `Copy-of-self subagents require a catalog model. Specify one of the listed agents: ${names.join(", ")}.`,
			}
		}
		provider = managed.provider
		modelId = managed.id
	}
	const baseRequest = readRequest?.(request.operationId) ?? request
	const cleanContext = stripSubagentRosterContext(baseRequest.systemContext, config)
	const parentPrompt = [baseRequest.system, cleanContext]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join("\n\n")
	return {
		ok: true,
		target: {
			provider,
			modelId,
			instructions: withSubagentNote(parentPrompt.length === 0 ? null : parentPrompt),
			...(request.modelCredentialId === undefined
				? {}
				: { modelCredentialId: request.modelCredentialId }),
			...(request.effort === undefined ? {} : { effort: request.effort }),
		},
	}
}

export interface HarnessSubagentsOptions {
	readonly host: HarnessToolHost
	/**
	 * The underlying tool host exposed to child subagents (excluding codemode and subagent).
	 * Defaults to `host` with `subagent` and `codemode` stripped.
	 */
	readonly childHost?: HarnessToolHost
	readonly actions: Pick<ReturnType<typeof makeHarnessToolActions>, "invoke">
	readonly storage: SubagentStorage
	readonly session: string
	readonly providerConfig: ProviderRuntimeConfig
	readonly modelCredentials?: ProviderCredentials
	readonly receipts: ProviderUsageRecorder
	readonly usageTracker: SubagentUsageTracker
	readonly toolLimitReached?: (operationId: string) => boolean
	readonly readRequest?: (operationId: string) => HarnessTurnRequest | undefined
	readonly turnSignal?: (operationId: string) => AbortSignal | undefined
	/** Optional override for tests to inject scripted `@earendil-works/pi-ai` models. */
	readonly createModels?: (config: ProviderRuntimeConfig) => MutableModels
}

export type HarnessSubagentHost = HarnessToolHost & {
	readonly cleanupOperation: (operationId: string) => void
}

const subagentsEnabled = (request: HarnessTurnRequest): boolean =>
	request.subagents !== undefined && request.repliesOnly !== true

const toolCallsOf = (message: AssistantMessage): Array<ToolCall> =>
	message.content.filter((block): block is ToolCall => block.type === "toolCall")

const assistantTextOf = (message: AssistantMessage): string =>
	message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")

const childToolResultContent = (
	acceptsImages: boolean,
	result: Extract<Awaited<ReturnType<HarnessToolHost["call"]>>, { readonly kind: "result" }>,
): Array<typeof SubagentToolContentPart.Type> => {
	const raw = acceptsImages
		? modelToolContent(result.result, result.truncated)
		: [{ type: "text" as const, text: modelToolText(result.result, result.truncated) }]
	const parts: Array<typeof SubagentToolContentPart.Type> = raw.map((part) =>
		part.type === "text"
			? { type: "text" as const, text: part.text }
			: { type: "image" as const, data: part.data, mimeType: part.mimeType },
	)
	return parts.length === 0 ? [{ type: "text" as const, text: "" }] : parts
}

export const withHarnessSubagents = (options: HarnessSubagentsOptions): HarnessSubagentHost => {
	const {
		host,
		actions,
		storage,
		session,
		providerConfig,
		modelCredentials,
		receipts,
		usageTracker,
		toolLimitReached,
		readRequest,
		turnSignal,
	} = options
	const childHost = options.childHost ?? host
	const createModels = options.createModels ?? createProviderModels
	const activeByOperation = new Map<string, Set<string>>()
	const trackedStateKeys = new Map<string, Set<string>>()

	const rememberStateKey = (operationId: string, key: string) => {
		let keys = trackedStateKeys.get(operationId)
		if (keys === undefined) {
			keys = new Set<string>()
			trackedStateKeys.set(operationId, keys)
		}
		keys.add(key)
	}

	const deleteStateKey = (operationId: string, key: string) => {
		storage.kv.delete(key)
		const keys = trackedStateKeys.get(operationId)
		if (keys !== undefined) {
			keys.delete(key)
			if (keys.size === 0) {
				trackedStateKeys.delete(operationId)
			}
		}
	}

	const cleanupOperation = (operationId: string) => {
		activeByOperation.delete(operationId)
		const tracked = trackedStateKeys.get(operationId)
		if (tracked !== undefined) {
			for (const key of tracked) {
				storage.kv.delete(key)
			}
			trackedStateKeys.delete(operationId)
		}
		clearSubagentOperationState(storage, operationId)
	}

	const executeSubagent = async (
		request: HarnessTurnRequest,
		arguments_: Schema.JsonObject,
		callSignal: AbortSignal,
		taskId: number,
	): Promise<
		ManagedToolResult | { readonly kind: "paused"; readonly action: HarnessParkedCall }
	> => {
		const config = request.subagents
		if (config === undefined || request.repliesOnly === true) {
			return toolError(SUBAGENT_UNAVAILABLE_ERROR)
		}
		const parsed = decodeSubagentArgs(arguments_)
		if (Option.isNone(parsed)) {
			return toolError("The subagent tool requires a task string.")
		}
		const parentToolUseId = toolUseId(request.turn, taskId)
		const stateKey = subagentStateKey(request.operationId, parentToolUseId)
		const saved = readSubagentState(storage.kv, stateKey)

		let active = activeByOperation.get(request.operationId)
		if (active === undefined) {
			active = new Set<string>()
			activeByOperation.set(request.operationId, active)
		}
		if (
			saved === undefined &&
			!active.has(parentToolUseId) &&
			active.size >= config.maxConcurrent
		) {
			return toolError(subagentConcurrencyRefusal(config.maxConcurrent))
		}
		active.add(parentToolUseId)

		const parentSignal = turnSignal?.(request.operationId)
		const signal =
			parentSignal !== undefined && parentSignal !== callSignal
				? AbortSignal.any([parentSignal, callSignal])
				: callSignal

		try {
			signal.throwIfAborted()
			const targetResult = resolveChildTarget(
				request,
				config,
				parsed.value.agent,
				providerConfig,
				readRequest,
			)
			if (!targetResult.ok) {
				deleteStateKey(request.operationId, stateKey)
				return toolError(targetResult.error)
			}
			const { target } = targetResult

			let childProviderConfig: ProviderRuntimeConfig = providerConfig
			if (target.modelCredentialId !== undefined) {
				const available =
					modelCredentials !== undefined &&
					(await modelCredentials.has(target.modelCredentialId, target.provider, signal)) === true
				signal.throwIfAborted()
				if (!available) {
					deleteStateKey(request.operationId, stateKey)
					return toolError("The subagent's model credential is no longer available.")
				}
				const childFetch = modelCredentials.fetch(
					target.modelCredentialId,
					target.provider,
					() => !signal.aborted,
				)
				childProviderConfig = {
					...providerConfig,
					baseUrlOverrides: { ...providerConfig.baseUrlOverrides, [target.provider]: null },
					managedProviderFetch: (asked: string) =>
						asked === target.provider ? childFetch : undefined,
				}
			}

			const baseModels = createModels(childProviderConfig)
			const model = baseModels.getModel(target.provider, target.modelId)
			if (model === undefined) {
				deleteStateKey(request.operationId, stateKey)
				return toolError("The subagent's model is not available.")
			}
			if (
				target.modelCredentialId === undefined &&
				(await baseModels.checkAuth(target.provider)) === undefined
			) {
				deleteStateKey(request.operationId, stateKey)
				return toolError("Configure credentials for the subagent's model provider.")
			}
			signal.throwIfAborted()

			const { builtins: _parentBuiltins, ...requestWithoutBuiltins } = request
			const childRequest: HarnessTurnRequest =
				target.listed === undefined
					? request
					: {
							...requestWithoutBuiltins,
							...(target.listed.builtins === undefined ? {} : { builtins: target.listed.builtins }),
						}

			const rawDeclarations = await childHost.list(childRequest, signal)
			signal.throwIfAborted()
			const allowedDeclarations = rawDeclarations.filter((tool) => {
				if (tool.name === SUBAGENT_TOOL_NAME || tool.name === "codemode") {
					return false
				}
				if (target.listed !== undefined) {
					return (
						BUILTIN_TOOL_NAME_SET.has(tool.name) &&
						builtinPermission(target.listed.builtins, tool.name) !== null
					)
				}
				return true
			})
			const allowedNames = new Set(allowedDeclarations.map(({ name }) => name))
			const childTools: Array<Tool> = allowedDeclarations.map(
				({ name, description, parameters }) => ({
					name,
					description,
					parameters,
				}),
			)

			const recorded = recordModelRequests(
				capOutputTokens(baseModels),
				session,
				() => request.turn,
				(usedModel: Parameters<typeof modelPriceEvidence>[1]) =>
					modelPriceEvidence(childProviderConfig, usedModel),
				receipts,
				() => toolLimitReached?.(request.operationId) === true,
			)
			const reasoning =
				target.effort === undefined ? undefined : clampThinkingLevel(model, target.effort)
			const acceptsImages = model.input.includes("image")

			let round = saved?.round ?? 0
			const messages: Array<Message> =
				saved === undefined
					? [{ role: "user", content: parsed.value.task, timestamp: Date.now() }]
					: restoreMessages(saved.messages)
			let pendingCalls: Array<SubagentPendingToolCall> =
				saved === undefined ? [] : [...saved.pendingCalls]
			let completedResults: Array<SubagentCompletedToolResult> =
				saved === undefined ? [] : [...saved.completedResults]

			for (;;) {
				signal.throwIfAborted()
				if (pendingCalls.length > 0) {
					while (pendingCalls.length > 0) {
						signal.throwIfAborted()
						const pending = pendingCalls[0]
						if (pending === undefined) {
							break
						}
						if (pending.argumentsError !== undefined) {
							completedResults.push({
								toolCallId: pending.id,
								toolName: pending.name,
								content: [{ type: "text", text: pending.argumentsError }],
								isError: true,
								timestamp: Date.now(),
							})
							pendingCalls.shift()
							continue
						}
						if (!allowedNames.has(pending.name)) {
							completedResults.push({
								toolCallId: pending.id,
								toolName: pending.name,
								content: [
									{
										type: "text",
										text: `Tool "${pending.name}" is not available to this subagent.`,
									},
								],
								isError: true,
								timestamp: Date.now(),
							})
							pendingCalls.shift()
							continue
						}
						const outcome = await childHost.call(
							childRequest,
							{
								id: pending.actionCallId,
								name: pending.name,
								arguments: pending.arguments,
								subagentId: parentToolUseId,
							},
							signal,
						)
						signal.throwIfAborted()
						if (outcome.kind === "paused") {
							rememberStateKey(request.operationId, stateKey)
							storage.kv.put<SubagentStateRecord>(stateKey, {
								round,
								messages: serializeMessages(messages),
								pendingCalls: [...pendingCalls],
								completedResults: [...completedResults],
							})
							await storage.sync()
							return outcome
						}
						completedResults.push({
							toolCallId: pending.id,
							toolName: pending.name,
							content: childToolResultContent(acceptsImages, outcome),
							isError: outcome.result.isError,
							timestamp: Date.now(),
						})
						pendingCalls.shift()
						if (toolLimitReached?.(request.operationId) === true) {
							deleteStateKey(request.operationId, stateKey)
							return toolError(TOOL_LIMIT_MESSAGE)
						}
					}
					for (const completed of completedResults) {
						messages.push({
							role: "toolResult",
							toolCallId: completed.toolCallId,
							toolName: completed.toolName,
							content: [...completed.content],
							isError: completed.isError,
							timestamp: completed.timestamp,
						})
					}
					pendingCalls = []
					completedResults = []
					round += 1
				}

				if (round >= MAX_SUBAGENT_TOOL_ROUNDS) {
					deleteStateKey(request.operationId, stateKey)
					return toolError(subagentStoppedError("max_turns"))
				}

				const context: Context = {
					systemPrompt: target.instructions,
					messages,
					...(childTools.length === 0 ? {} : { tools: childTools }),
				}
				const response = await recorded.completeSimple(model, context, {
					signal,
					...(reasoning === undefined || reasoning === "off" ? {} : { reasoning }),
				})
				usageTracker.add(request.operationId, assistantMessageUsage(response))
				signal.throwIfAborted()

				if (response.stopReason === "aborted") {
					deleteStateKey(request.operationId, stateKey)
					return toolError(subagentStoppedError("aborted"))
				}
				if (response.stopReason === "error") {
					deleteStateKey(request.operationId, stateKey)
					const failure = providerFailureOf(response)
					if (
						response.errorMessage === MODEL_SPEND_REFUSAL_MESSAGE ||
						failure.error_type === "billing_error"
					) {
						return toolError(MODEL_SPEND_REFUSAL_MESSAGE)
					}
					if (response.errorMessage === TOOL_LIMIT_MESSAGE) {
						return toolError(TOOL_LIMIT_MESSAGE)
					}
					return toolError(subagentStoppedError("model_error"))
				}

				const calls = toolCallsOf(response)
				if (calls.length > 0) {
					messages.push(response)
					pendingCalls = calls.map((call, index) => ({
						id: call.id,
						name: call.name,
						arguments: isJsonObject(call.arguments) ? call.arguments : {},
						actionCallId: `subagent:${parentToolUseId}:${round}:${index}:${call.id}`,
						...(call.argumentsError === undefined ? {} : { argumentsError: call.argumentsError }),
					}))
					completedResults = []
					continue
				}

				deleteStateKey(request.operationId, stateKey)
				const fullText = assistantTextOf(response)
				if (fullText.length === 0) {
					return toolError(SUBAGENT_EMPTY_ANSWER_ERROR)
				}
				const text = truncateText(fullText, MAX_TOOL_RESULT_TEXT_LENGTH)
				return {
					content: [{ type: "text", text }],
					isError: false,
					...(response.stopReason === "length" || text !== fullText
						? { truncated: true as const }
						: {}),
				}
			}
		} finally {
			const current = activeByOperation.get(request.operationId)
			if (current !== undefined) {
				current.delete(parentToolUseId)
				if (current.size === 0) {
					activeByOperation.delete(request.operationId)
				}
			}
		}
	}

	return {
		...(host.projectLegacyDiscovery === undefined
			? {}
			: { projectLegacyDiscovery: host.projectLegacyDiscovery }),
		cleanupOperation,
		list: async (request, signal) => {
			const offered = await host.list(request, signal)
			if (!subagentsEnabled(request) || offered.some(({ name }) => name === SUBAGENT_TOOL_NAME)) {
				return offered
			}
			return [...offered, subagentToolDeclaration]
		},
		call: async (request, call, signal, visibility) => {
			if (call.name !== SUBAGENT_TOOL_NAME) {
				return host.call(request, call, signal, visibility)
			}
			if (visibility === "private") {
				return {
					kind: "result",
					result: toolError("Scripts cannot call the subagent tool."),
				}
			}
			if (!subagentsEnabled(request)) {
				return {
					kind: "result",
					result: toolError(SUBAGENT_UNAVAILABLE_ERROR),
				}
			}
			return actions.invoke(
				request,
				call,
				{
					name: SUBAGENT_TOOL_NAME,
					server: "",
					awaits: null,
					resumable: true,
					execute: (arguments_, activeSignal, taskId) =>
						executeSubagent(request, arguments_, activeSignal, taskId),
				},
				signal,
				visibility,
			)
		},
	}
}
