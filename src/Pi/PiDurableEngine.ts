import { boundToolEvents, turnCalls } from "../Protocol/ToolEventBounds.ts"
import type { McpToolOf, TurnCalls } from "../Protocol/ToolEventBounds.ts"
import type { ModelUsage, ToolEvent } from "../Protocol/SessionFields.ts"
import type { CredentialReference } from "../Providers/Credentials.ts"
import { providerFailureStatus } from "../Providers/ProviderFailures.ts"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { clampThinkingLevel } from "@earendil-works/pi-ai"
import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	ModelThinkingLevel,
	ToolCall,
} from "@earendil-works/pi-ai"
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate"
import {
	AssistantEntry,
	CompactionEntry,
	DEFAULT_COMPACTION_POLICY,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	ResetEntry,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable"
import type {
	AgentChange,
	ContextEdit,
	Conversation,
	Cursor,
	EntryId,
	EntryRecord,
	Harness,
	SignalResult,
	SignalToken,
	TaskId,
	ToolRegistration,
	UserInput,
} from "@earendil-works/pi-durable"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Predicate from "effect/Predicate"
import { checkCatalogProviderCredentials } from "./PiCatalog.ts"
import { PI_HARNESS_SETTINGS } from "./PiContextBudget.ts"
import { deliverAnswer, parkedActions, waitedOnAnAnswer } from "./PiActions.ts"
import type { ActionAnswer, ParkedAction } from "./PiActions.ts"
import {
	hasAssistantReply,
	mapAssistantMessageToOutcome,
	mapUnansweredToError,
} from "./PiRefusals.ts"
import { ActiveUsage, OperationTurn, SessionSystemContext } from "./PiDocRegistry.ts"
import { MCP_UNCONFIRMED_KEY, publishedIn } from "./PiMcpTypes.ts"
import { detailsWereCut } from "./PiResultBounds.ts"
import { disabledBuiltinTools } from "../Protocol/BuiltinTools.ts"
import { rejectionIn } from "./PiRejection.ts"
import {
	beginTurnUsage,
	enterTurnUsageSegment,
	lastReported,
	pauseTurnUsage,
	settleTurnUsage,
} from "./PiTurnUsage.ts"
import { failedHarnessTurn, unavailableModelCredential } from "../Harness/HarnessTurn.ts"
import { toolLimitFailure } from "../Harness/ToolLimit.ts"
import { HarnessAnswerRefused, mcpServerErrorKey } from "../Harness/TurnContract.ts"
import type {
	AgentEffort,
	McpServerError,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "../Harness/TurnContract.ts"
import { hasImages, imageRefusal, userInput } from "./PiImages.ts"
import { SUBAGENT_TOOL_NAME, subagentCredentialConflict } from "../Protocol/Subagents.ts"
import { subagentChildren, subagentRequestId } from "./Subagent.ts"
import { projectSavedToolResult } from "../LegacyDiscovery/index.ts"
import type { SavedConnectorResultProjection } from "../LegacyDiscovery/index.ts"

export interface PiDurableBackend {
	readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
	readonly hasApiKey: (provider: string) => boolean
	readonly hasModelCredential?: (id: CredentialReference, provider: string) => Promise<boolean>
	readonly model?: (provider: string, modelId: string) => Model<Api> | undefined
	readonly missingCredentialsMessage?: (provider: string) => string
	readonly isCancelled: (operationId: string) => boolean
	readonly enterWorkspace: (turn: number, operationId: string) => Promise<boolean>
	readonly enterPreviewSegment?: (operationId: string, segment: number) => void
	readonly pi: () => Promise<Harness>
	readonly ensureRoot: (agent: AgentChange) => Promise<void>
	readonly submit: (input: UserInput, operationId: string) => Promise<void>
	readonly wait: (
		operationId: string,
		signal?: AbortSignal,
	) => Promise<
		{ readonly status: "done" } | { readonly status: "unanswered"; readonly reason?: string }
	>
	readonly abort: (operationId: string) => Effect.Effect<boolean>
	readonly signal: <T>(
		taskId: TaskId,
		token: SignalToken<T>,
		key: string,
		value: T,
	) => Promise<SignalResult>
	readonly reset: Effect.Effect<never>
	readonly turnCalls?: (turn: number) => TurnCalls
	readonly toolLimitReached?: (operationId: string) => boolean
	readonly savedCatalogProjection?: (
		operationId: string,
		turn: number,
	) => SavedConnectorResultProjection | undefined
	readonly publishMcp?: (request: HarnessTurnRequest) => Promise<boolean>
	readonly discoverMcp?: (request: HarnessTurnRequest, signal: AbortSignal) => Promise<void>
	readonly untilCancelled?: <A>(
		operationId: string,
		work: (cancelled: AbortSignal) => Promise<A>,
	) => Promise<A>
	readonly mcpToolOf?: McpToolOf
	readonly mcpErrors?: (turn: number) => ReadonlyArray<McpServerError>
}

const submissionOf = (pi: Harness, operationId: string) =>
	pi.commit((tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, operationId), BACKGROUND_CONTEXT)

const operationTurn = async (pi: Harness, operationId: string) =>
	(await pi.snapshot(OperationTurn, operationId, BACKGROUND_CONTEXT))?.turn

const readAssistantMessage = async (
	pi: Harness,
	operationId: string,
): Promise<AssistantMessage | null> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input" || record.status !== "done") {
		return null
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		return null
	}
	const page = await conversation.entries(
		{ minEntryId: record.answer, maxEntryId: record.answer },
		1,
		undefined,
		BACKGROUND_CONTEXT,
	)
	const entry = page.items[0]
	const firstMessage = entry?.model?.[0]
	return firstMessage?.role === "assistant" ? firstMessage : null
}

const readAssistantTurn = async (
	pi: Harness,
	operationId: string,
): Promise<{
	readonly answer: AssistantMessage
	readonly thinkingMessages: ReadonlyArray<AssistantMessage>
} | null> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input" || record.status !== "done") {
		return null
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		return null
	}
	const page = await conversation.entries(
		{ minEntryId: record.answer, maxEntryId: record.answer },
		1,
		undefined,
		BACKGROUND_CONTEXT,
	)
	const answerEntry = page.items[0]
	const answer = answerEntry?.model?.[0]
	if (answer?.role !== "assistant") {
		return null
	}
	if (record.entry === undefined) {
		return { answer, thinkingMessages: [answer] }
	}
	const thinkingMessages: Array<AssistantMessage> = []
	let sawAnswer = false
	for await (const entry of turnEntries(conversation, record.entry, record.answer)) {
		if (!AssistantEntry.is(entry)) {
			continue
		}
		for (const message of entry.model ?? []) {
			if (
				message.role === "assistant" &&
				message.stopReason !== "error" &&
				message.stopReason !== "aborted"
			) {
				thinkingMessages.push(message)
			}
		}
		if (entry.id === record.answer) {
			sawAnswer = true
		}
	}
	if (!sawAnswer && answer.stopReason !== "error" && answer.stopReason !== "aborted") {
		thinkingMessages.push(answer)
	}
	return { answer, thinkingMessages }
}

const TURN_ENTRY_PAGE_SIZE = 8

const handedOff = (entry: EntryRecord, runTasks: ReadonlySet<TaskId>): boolean =>
	ResetEntry.is(entry) &&
	(entry.model?.length ?? 0) > 0 &&
	entry.byTaskId !== undefined &&
	runTasks.has(entry.byTaskId)

async function* turnEntries(
	conversation: Conversation,
	userEntryId: EntryId,
	upTo?: EntryId,
): AsyncGenerator<EntryRecord> {
	const runTasks = new Set<TaskId>()
	let cursor: Cursor | undefined
	do {
		const page = await conversation.entries(
			{
				minEntryId: userEntryId,
				...(upTo === undefined ? {} : { maxEntryId: upTo }),
				order: "ascending",
			},
			TURN_ENTRY_PAGE_SIZE,
			cursor,
			BACKGROUND_CONTEXT,
		)
		for (const entry of page.items) {
			if (entry.id <= userEntryId) {
				continue
			}
			if (UserEntry.is(entry) || (ResetEntry.is(entry) && !handedOff(entry, runTasks))) {
				return
			}
			if (AssistantEntry.is(entry) && entry.byTaskId !== undefined) {
				runTasks.add(entry.byTaskId)
			}
			yield entry
		}
		cursor = page.next
	} while (cursor !== undefined)
}

const readFailedAssistantMessage = async (
	pi: Harness,
	operationId: string,
): Promise<AssistantMessage | undefined> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input" || record.entry === undefined) {
		return undefined
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		return undefined
	}
	let failed: AssistantMessage | undefined
	for await (const entry of turnEntries(conversation, record.entry)) {
		for (const message of entry.model ?? []) {
			if (message.role === "assistant" && message.stopReason === "error") {
				failed = message
			}
		}
	}
	return failed
}

interface TurnEntries {
	readonly ids: ReadonlyArray<EntryId>
	readonly compaction: EntryRecord | undefined
}

export const readTurnEntries = async (
	conversation: Conversation,
	userEntryId: EntryId,
): Promise<TurnEntries> => {
	const ids: Array<EntryId> = [userEntryId]
	let compaction: EntryRecord | undefined
	for await (const entry of turnEntries(conversation, userEntryId)) {
		if (CompactionEntry.is(entry)) {
			compaction = entry
		} else if (AssistantEntry.is(entry) || ToolResultEntry.is(entry)) {
			ids.push(entry.id)
		}
	}
	return { ids, compaction }
}

const cutBeforeStored = (entry: EntryRecord): boolean =>
	ToolResultEntry.is(entry) &&
	entry.data.diagnostics.some((diagnostic) => diagnostic.code === "truncated")

export const readTurnToolEvents = async (
	pi: Harness,
	operationId: string,
	turn: number,
	mcpToolOf?: McpToolOf,
	calls?: TurnCalls,
	projectSavedCatalog?: SavedConnectorResultProjection,
	signal?: AbortSignal,
): Promise<Array<ToolEvent>> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input" || record.entry === undefined) {
		return []
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		return []
	}
	const head = (await conversation.entries({}, 1, undefined, BACKGROUND_CONTEXT)).items[0]?.id
	if (head === undefined) {
		return []
	}
	const base: McpToolOf = mcpToolOf ?? (() => undefined)
	let scoped = base
	const delegations = new Set<string>()
	const delegatedBy = new Set<TaskId>()
	// The event reader must not reserve execution slots for old transcripts or policy refusals.
	const projected = turnCalls()
	for (const taskId of calls?.admitted() ?? []) projected.admit(taskId)
	const bounds = boundToolEvents(turn, (name) => scoped(name), projected)
	const visitAll = async (
		entries: AsyncIterable<EntryRecord>,
		subagent_id: string | undefined,
	): Promise<boolean> => {
		const askedBy = new Map<string, { task: TaskId | undefined; call: ToolCall }>()
		const visit = async (entry: EntryRecord) => {
			for (const message of entry.model ?? []) {
				if (message.role === "assistant") {
					if (message.stopReason !== "toolUse") {
						continue
					}
					bounds.round()
					for (const block of message.content) {
						if (block.type === "toolCall") {
							if (subagent_id === undefined && block.name === SUBAGENT_TOOL_NAME) {
								delegations.add(block.id)
							}
							askedBy.set(block.id, { task: entry.byTaskId, call: block })
							bounds.use({
								id: block.id,
								name: block.name,
								input: block.arguments,
								...(subagent_id === undefined ? {} : { subagent_id }),
							})
						}
					}
				} else if (
					message.role === "toolResult" &&
					entry.byTaskId !== undefined &&
					entry.byTaskId !== askedBy.get(message.toolCallId)?.task
				) {
					if (subagent_id === undefined && delegations.has(message.toolCallId)) {
						delegatedBy.add(entry.byTaskId)
					}
					const result = await projectSavedToolResult(
						projectSavedCatalog,
						message,
						askedBy.get(message.toolCallId)?.call,
						signal,
					)
					const rejected = rejectionIn(result.details)
					const published = publishedIn(result.details)
					const truncated =
						result !== message
							? false
							: published === undefined
								? cutBeforeStored(entry) ||
									detailsWereCut(result.details) ||
									result.content.some((block) => block.type !== "text")
								: published.truncated === true
					bounds.result({
						id: message.toolCallId,
						task_id: entry.byTaskId,
						content:
							published?.content ??
							result.content.map((block) => ({
								type: "text",
								text: block.type === "text" ? block.text : `[${block.mimeType} image]`,
							})),
						is_error: result.isError,
						...(truncated ? { truncated: true as const } : {}),
						...(Predicate.hasProperty(result.details, MCP_UNCONFIRMED_KEY) &&
						result.details[MCP_UNCONFIRMED_KEY] === true
							? { unconfirmed: true as const }
							: {}),
						...(rejected === undefined ? {} : { rejected }),
						...(waitedOnAnAnswer(result.details) ? { use_published: true as const } : {}),
					})
				}
			}
		}
		for await (const entry of entries) {
			if (AssistantEntry.is(entry) || ToolResultEntry.is(entry)) {
				await visit(entry)
				if (bounds.complete()) {
					return true
				}
			}
		}
		return false
	}
	if (
		(await visitAll(turnEntries(conversation, record.entry, head), undefined)) ||
		delegations.size === 0
	) {
		return bounds.events()
	}
	for (const child of await subagentChildren(pi, turn, record.entry)) {
		// A settled turn's children all answered into it; a later turn's children are not this turn's.
		if (record.status !== "placed" && !delegatedBy.has(child.owner)) {
			continue
		}
		const [input, childConversation] = await Promise.all([
			pi.commit(
				(tx) => tx.submissionByRequest(child.conversation, subagentRequestId(child.owner)),
				BACKGROUND_CONTEXT,
			),
			pi.conversation(child.conversation, BACKGROUND_CONTEXT),
		])
		if (input?.type !== "input" || input.entry === undefined || childConversation === undefined) {
			continue
		}
		scoped = child.toolOf(base)
		bounds.round()
		if (await visitAll(turnEntries(childConversation, input.entry), child.subagent_id)) {
			break
		}
	}
	return bounds.events()
}

export const RestoredHistoryLimit = Context.Reference<number>("@checkfu/api/RestoredHistoryLimit", {
	defaultValue: () => 1024 * 1024,
})

const EARLIER_HISTORY_GONE = "[Earlier messages of this conversation are no longer available.]"

const byteLength = (message: Message): number =>
	new TextEncoder().encode(JSON.stringify(message)).byteLength

const newestTurnsWithin = (
	messages: ReadonlyArray<Message>,
	limit: number,
): ReadonlyArray<Message> => {
	const sizes = messages.map(byteLength)
	if (sizes.reduce((total, size) => total + size, 0) <= limit) {
		return messages
	}
	let start = messages.length
	let kept = 0
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		kept += sizes[index] ?? 0
		if (kept > limit) {
			break
		}
		if (messages[index]?.role === "user") {
			start = index
		}
	}
	return [
		{ role: "user", content: EARLIER_HISTORY_GONE, timestamp: messages[start]?.timestamp ?? 0 },
		...messages.slice(start),
	]
}

const publishedBefore = async (
	conversation: Conversation,
	userEntryId: EntryId,
	compaction: EntryRecord,
	limit: number,
): Promise<ReadonlyArray<Message>> => {
	const page = await conversation.entries(
		{ maxEntryId: userEntryId },
		2,
		undefined,
		BACKGROUND_CONTEXT,
	)
	const last = page.items.find((entry) => entry.id < userEntryId)
	if (last === undefined) {
		return []
	}
	const view = await conversation.context(BACKGROUND_CONTEXT, { at: last.id })
	const cut = compaction.head
	const messages = view.entries.flatMap((entry, index) =>
		entry.head !== undefined || cut === undefined || entry.id < cut
			? (view.contributions[index] ?? []).filter((message) => message.role !== "system")
			: [],
	)
	return newestTurnsWithin(messages, limit)
}

const omitTurnEntries = async (
	pi: Harness,
	operationId: string,
	restoredLimit: number,
): Promise<void> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input" || record.entry === undefined) {
		return
	}
	if (record.status !== "unanswered" && record.status !== "done") {
		return
	}
	const requestId = `omit:${operationId}`
	const omitted = await pi.commit(
		(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId),
		BACKGROUND_CONTEXT,
	)
	if (omitted !== undefined) {
		await (await pi.submission(omitted.id, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT)
		return
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		return
	}
	const { ids, compaction } = await readTurnEntries(conversation, record.entry)
	const edits: Array<ContextEdit> = [
		...ids.map((target) => ({ target, action: "omit" as const })),
		...(compaction === undefined
			? []
			: [
					{
						target: compaction.id,
						action: "replace" as const,
						messages: await publishedBefore(conversation, record.entry, compaction, restoredLimit),
					},
				]),
	]
	const submission = await conversation.submit(
		{
			type: "write",
			requestId,
			entry: { kind: "checkfu.omit_unanswered", edits },
		},
		BACKGROUND_CONTEXT,
	)
	await submission.wait(BACKGROUND_CONTEXT)
}

const seedPublishedHistory = async (pi: Harness, request: HarnessTurnRequest): Promise<void> => {
	if (request.published === undefined) {
		return
	}
	const requestId = "checkfu:published-history"
	const saved = await pi.commit(
		(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId),
		BACKGROUND_CONTEXT,
	)
	if (saved !== undefined) {
		await (await pi.submission(saved.id, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT)
		return
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		throw new Error("Pi must have a conversation before Checkfu can seed its history.")
	}
	const messages = request.published.flatMap<Message>(({ user, assistant }) => [
		{ role: "user", content: user, timestamp: 0 },
		{
			role: "assistant",
			api: "openai-responses",
			provider: request.provider,
			model: request.modelId,
			content: [{ type: "text", text: assistant }],
			stopReason: "stop",
			timestamp: 0,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	])
	const submission = await conversation.submit(
		{
			type: "write",
			requestId,
			entry: { kind: "checkfu.published-history", model: messages },
		},
		BACKGROUND_CONTEXT,
	)
	await submission.wait(BACKGROUND_CONTEXT)
}

const ZERO_MODEL_USAGE: ModelUsage = { input_tokens: 0, output_tokens: 0 }

const finalizeSettledTurn = async (
	pi: Harness,
	operationId: string,
	restoredLimit: number,
): Promise<void> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input") {
		return
	}
	if (record.status === "unanswered") {
		await omitTurnEntries(pi, operationId, restoredLimit)
		return
	}
	if (record.status === "done") {
		const answer = await readAssistantMessage(pi, operationId)
		if (answer === null || !hasAssistantReply(answer)) {
			await omitTurnEntries(pi, operationId, restoredLimit)
		}
	}
}

export const abortOperation = async (pi: Harness, operationId: string): Promise<boolean> => {
	const record = await submissionOf(pi, operationId)
	if (record === undefined || record.status === "done" || record.status === "unanswered") {
		return true
	}
	const outcome = await pi.abortSubmission(record.id, BACKGROUND_CONTEXT, ROOT_CONVERSATION_ID)
	if (outcome !== "already_placed") {
		return outcome === "aborted"
	}
	const live = await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	const run = live?.run
	if (run !== undefined && run.inputs.includes(record.id)) {
		await pi.abortTask(run.taskId, BACKGROUND_CONTEXT)
	}
	return true
}

type Settled =
	| { readonly status: "done" }
	| { readonly status: "unanswered"; readonly reason?: string }

const PAUSE_POLL_MS = 100

const settleOrPause = async (
	backend: PiDurableBackend,
	operationId: string,
	turn: number,
	signal: AbortSignal,
): Promise<
	Settled | { readonly status: "paused"; readonly calls: ReadonlyArray<ParkedAction> }
> => {
	const stop = new AbortController()
	const settled = backend.wait(operationId, AbortSignal.any([signal, stop.signal]))
	settled.catch(() => undefined)
	try {
		while (true) {
			const tick = new Promise<undefined>((resolve) => {
				setTimeout(resolve, PAUSE_POLL_MS)
			})
			const winner = await Promise.race([settled, tick])
			if (winner !== undefined) {
				return winner
			}
			if (signal.aborted) {
				return await settled
			}
			const pi = await backend.pi()
			const record = await submissionOf(pi, operationId)
			if (record?.type === "input" && record.status === "placed") {
				const calls = await parkedActions(pi, turn)
				// Inspecting live tasks can race with settlement and a successor's submission.
				if (calls !== undefined && (await submissionOf(pi, operationId))?.status === "placed") {
					stop.abort()
					return { status: "paused", calls }
				}
			}
		}
	} catch (error) {
		stop.abort()
		throw error
	}
}

export const pausePiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
	pause: string,
	segment?: number,
): Effect.Effect<ModelUsage> =>
	backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			return pauseTurnUsage(pi, operationId, pause, segment, async () => {
				const turn = await operationTurn(pi, operationId)
				if (turn === undefined) {
					return
				}
				const matchesPause = async () =>
					(await parkedActions(pi, turn))?.map((call) => call.tool_use_id).join(",") === pause
				if (!(await matchesPause())) {
					return
				}
				const events = await readTurnToolEvents(
					pi,
					operationId,
					turn,
					backend.mcpToolOf,
					backend.turnCalls?.(turn),
				)
				const mcpErrors = backend.mcpErrors?.(turn) ?? []
				if (await matchesPause()) {
					return {
						tools: [...new Set(events.map((event) => event.tool_use_id))],
						mcpErrors: mcpErrors.map(mcpServerErrorKey),
					}
				}
			})
		}),
	)

const answerImageRefusal = async (
	backend: PiDurableBackend,
	pi: Harness,
	answer: ActionAnswer,
): Promise<HarnessAnswerRefused | undefined> => {
	if (answer.type !== "result" || !hasImages(answer.images)) {
		return undefined
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	const model = (await conversation?.agent(BACKGROUND_CONTEXT))?.model
	const refusal = imageRefusal(
		model === undefined ? undefined : backend.model?.(model.provider, model.modelId),
		model?.provider ?? "unknown",
		model?.modelId ?? "unknown",
		answer,
	)
	return refusal === undefined ? undefined : new HarnessAnswerRefused(refusal)
}

export const answerPiDurableCall = (
	backend: PiDurableBackend,
	tool_use_id: string,
	answer: ActionAnswer,
): Effect.Effect<"delivered" | "gone", HarnessAnswerRefused> =>
	Effect.flatMap(
		Effect.promise(async () => {
			const pi = await backend.pi()
			const refused = await answerImageRefusal(backend, pi, answer)
			return refused ?? (await deliverAnswer(pi, backend.signal, tool_use_id, answer))
		}),
		(outcome) => (typeof outcome === "string" ? Effect.succeed(outcome) : Effect.fail(outcome)),
	)

export const AbortGrace = Context.Reference<Duration.Input>("@checkfu/api/AbortGrace", {
	defaultValue: () => "10 seconds",
})

export const abortPiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		const grace = yield* AbortGrace
		const watched = yield* Effect.forkDetach(
			Effect.gen(function* () {
				const aborting = yield* Effect.forkDetach(backend.abort(operationId))
				return yield* Fiber.join(aborting).pipe(
					Effect.timeoutOrElse({ duration: grace, orElse: () => backend.reset }),
				)
			}),
		)
		return yield* Fiber.join(watched)
	})

const admitting = new WeakMap<PiDurableBackend, Map<string, Set<Deferred.Deferred<void>>>>()

const admissionsOf = (backend: PiDurableBackend) => {
	const existing = admitting.get(backend)
	if (existing !== undefined) {
		return existing
	}
	const created = new Map<string, Set<Deferred.Deferred<void>>>()
	admitting.set(backend, created)
	return created
}

export const turnThinkingLevel = (
	effort: AgentEffort | undefined,
	model: Model<Api> | undefined,
): ModelThinkingLevel | null =>
	effort === undefined ? null : model === undefined ? effort : clampThinkingLevel(model, effort)

type PiTurnAdmission = boolean | "missing_key" | "missing_model_credential" | "turn_conflict"

const admitPiTurn = (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.Effect<PiTurnAdmission> =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const done = Deferred.makeUnsafe<void>()
			const admissions = admissionsOf(backend)
			const active = admissions.get(request.operationId) ?? new Set()
			active.add(done)
			admissions.set(request.operationId, active)
			return done
		}),
		() => admitPiTurnUnderWay(backend, request),
		(done) =>
			Effect.andThen(
				Effect.sync(() => {
					const admissions = admissionsOf(backend)
					const active = admissions.get(request.operationId)
					active?.delete(done)
					if (active?.size === 0) {
						admissions.delete(request.operationId)
					}
				}),
				Deferred.succeed(done, undefined),
			),
	)

// Pi stores the filter by name and reads nothing else of a registration.
const toolFilter = (names: ReadonlyArray<string>): NonNullable<AgentChange["tools"]> | null =>
	names.length === 0
		? null
		: { remove: names.map((name) => ({ name }) as unknown as ToolRegistration) }

const admitPiTurnUnderWay = (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.Effect<PiTurnAdmission> => {
	const operationId = request.operationId
	const system = request.systemContext
	const agent: AgentChange = {
		tools:
			request.repliesOnly === true
				? []
				: toolFilter([
						...(request.builtins === undefined ? [] : disabledBuiltinTools(request.builtins)),
						...(request.subagents === undefined ? [SUBAGENT_TOOL_NAME] : []),
					]),
		model: { provider: request.provider, modelId: request.modelId },
		thinkingLevel: turnThinkingLevel(
			request.effort,
			backend.model?.(request.provider, request.modelId),
		),
		instructions: request.system !== null && request.system.length > 0 ? request.system : null,
		compaction: {
			...PI_HARNESS_SETTINGS.compaction,
			reserveTokens: DEFAULT_COMPACTION_POLICY.reserveTokens + estimateTextTokens(system ?? ""),
		},
	}
	return Effect.gen(function* () {
		const restoredLimit = yield* RestoredHistoryLimit
		let finalizedPrevious: string | undefined
		let discovered = false
		while (true) {
			const admitted = yield* backend.withLock(
				Effect.promise(async () => {
					const pi = await backend.pi()
					const submitted = (await submissionOf(pi, operationId)) !== undefined
					if (!submitted) {
						if (backend.isCancelled(operationId)) {
							return false
						}
						const credential = request.modelCredentialId
						if (credential === undefined) {
							if (!backend.hasApiKey(request.provider)) {
								return "missing_key"
							}
						} else {
							const available = await backend.hasModelCredential?.(credential, request.provider)
							if (available !== true || backend.isCancelled(operationId)) {
								const active = await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT)
								if (active?.operation === operationId && active.turn === request.turn) {
									await settleTurnUsage(pi, operationId)
								}
								return backend.isCancelled(operationId) ? false : "missing_model_credential"
							}
						}
					}
					const savedTurn = await operationTurn(pi, operationId)
					if (savedTurn !== undefined && savedTurn !== request.turn) {
						return "turn_conflict" as const
					}
					if (submitted) {
						return true
					}
					const hasRoot =
						(await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) !== undefined
					if (!hasRoot) {
						await backend.ensureRoot(agent)
					}
					if (backend.isCancelled(operationId)) {
						return false
					}
					while (true) {
						const turnState = await beginTurnUsage(
							pi,
							operationId,
							request.turn,
							savedTurn,
							finalizedPrevious,
						)
						if (turnState.status === "stale") {
							return false
						}
						if (turnState.status === "conflict") {
							return "turn_conflict" as const
						}
						if (turnState.status === "waiting") {
							return { waitingFor: turnState.operationId }
						}
						if (turnState.status === "finalize") {
							await finalizeSettledTurn(pi, turnState.operationId, restoredLimit)
							finalizedPrevious = turnState.operationId
							continue
						}
						break
					}
					if (hasRoot) {
						await backend.ensureRoot(agent)
					}
					if (backend.isCancelled(operationId)) {
						await settleTurnUsage(pi, operationId)
						return false
					}
					if (!(await backend.enterWorkspace(request.turn, request.operationId))) {
						await settleTurnUsage(pi, operationId)
						return false
					}
					if ((await backend.publishMcp?.(request)) === true && !discovered) {
						return "discover" as const
					}
					for (const unpublished of request.unpublishedOperationIds) {
						await omitTurnEntries(pi, unpublished, restoredLimit)
					}
					if (backend.isCancelled(operationId)) {
						return false
					}
					if (system !== undefined) {
						await pi.commit(async (tx) => {
							const stored = await tx.doc(SessionSystemContext)
							if (stored.text !== system) {
								stored.text = system
								stored.updated_at = Date.now()
							}
						}, BACKGROUND_CONTEXT)
					}
					await seedPublishedHistory(pi, request)
					if (backend.isCancelled(operationId)) {
						return false
					}
					await backend.submit(userInput(request.text, request.images), operationId)
					return true
				}),
			)
			if (admitted === "discover") {
				const discover = backend.discoverMcp
				const untilCancelled = backend.untilCancelled
				if (discover !== undefined) {
					yield* Effect.promise((interrupted) =>
						untilCancelled === undefined
							? discover(request, interrupted)
							: untilCancelled(operationId, (cancelled) =>
									discover(request, AbortSignal.any([interrupted, cancelled])),
								),
					)
				}
				discovered = true
				continue
			}
			if (typeof admitted !== "object") {
				return admitted
			}
			yield* abortPiDurableTurn(backend, admitted.waitingFor)
			yield* Effect.promise((signal) => backend.wait(admitted.waitingFor, signal))
		}
	})
}

const observeAdmittedPiTurn = Effect.fn("PiDurableEngine.observeAdmittedTurn")(function* (
	backend: PiDurableBackend,
	operationId: string,
	providerForLog: string,
	segment?: number,
): Effect.fn.Return<HarnessTurnOutcome> {
	const turn = yield* Effect.promise(async () => operationTurn(await backend.pi(), operationId))
	if (turn === undefined) {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "missing_turn_admission",
				message: "The submitted operation has no recorded turn.",
				terminal: true,
			},
		}
	}
	const settled = yield* Effect.promise((signal) =>
		settleOrPause(backend, operationId, turn, signal),
	)
	return yield* Effect.uninterruptible(
		Effect.gen(function* () {
			const pi = yield* Effect.promise(() => backend.pi())
			const { tool_events, mcp_errors } = yield* Effect.promise(async (signal) => {
				const reported = await lastReported(pi, operationId, segment)
				const reportedTools = new Set(reported.tools)
				const reportedErrors = new Set(reported.mcpErrors)
				const events = await readTurnToolEvents(
					pi,
					operationId,
					turn,
					backend.mcpToolOf,
					backend.turnCalls?.(turn),
					backend.savedCatalogProjection?.(operationId, turn),
					signal,
				)
				return {
					tool_events: events.filter((event) => !reportedTools.has(event.tool_use_id)),
					mcp_errors: (backend.mcpErrors?.(turn) ?? []).filter(
						(error) => !reportedErrors.has(mcpServerErrorKey(error)),
					),
				}
			})
			const reports = {
				...(tool_events.length === 0 ? {} : { tool_events }),
				...(mcp_errors.length === 0 ? {} : { mcp_errors }),
			}
			if (settled.status === "paused") {
				return { ok: "paused" as const, calls: settled.calls, ...reports }
			}
			const outcome = yield* settledOutcome(
				pi,
				operationId,
				settled,
				providerForLog,
				backend.toolLimitReached?.(operationId) === true,
			)
			return { ...outcome, ...reports }
		}),
	)
})

const settledOutcome = (
	pi: Harness,
	operationId: string,
	settled:
		| { readonly status: "done" }
		| { readonly status: "unanswered"; readonly reason?: string },
	providerForLog: string,
	toolLimited: boolean,
): Effect.Effect<HarnessTurnOutcome> =>
	Effect.gen(function* () {
		const restoredLimit = yield* RestoredHistoryLimit
		if (toolLimited && (settled.status === "done" || settled.reason !== "aborted")) {
			yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit))
			const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
			return toolLimitFailure(usage)
		}
		if (settled.status === "unanswered") {
			if (
				settled.reason === "aborted" ||
				settled.reason === "interrupted" ||
				settled.reason === "restart_limit"
			) {
				yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit))
				const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
				return { ok: false, error: { _tag: "TurnInterrupted", model_usage: usage } }
			}
			const failed =
				settled.reason === "model_error"
					? yield* Effect.promise(() => readFailedAssistantMessage(pi, operationId))
					: undefined
			yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit))
			const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
			const error = mapUnansweredToError(settled.reason, failed)
			const status = failed === undefined ? undefined : providerFailureStatus(failed)
			yield* Effect.logWarning("pi turn unanswered").pipe(
				Effect.annotateLogs({
					operationId,
					provider: providerForLog,
					reason: settled.reason ?? "unknown",
					...(failed === undefined
						? {}
						: {
								...(status === undefined ? {} : { status }),
								error_type: error.error_type,
								message: error.message,
							}),
				}),
			)
			return {
				ok: false,
				error: { ...error, model_usage: usage },
			}
		}

		const assistantTurn = yield* Effect.promise(() => readAssistantTurn(pi, operationId))
		if (assistantTurn === null) {
			yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit))
			const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
			return {
				ok: false,
				error: {
					_tag: "TurnFailed",
					error_type: "empty_model_reply",
					message: "Pi durable completed without an assistant entry.",
					model_usage: usage,
					terminal: false,
				},
			}
		}
		const { answer: assistantMessage, thinkingMessages } = assistantTurn
		const outcome = mapAssistantMessageToOutcome(
			assistantMessage,
			ZERO_MODEL_USAGE,
			thinkingMessages,
		)
		if (!outcome.ok) {
			yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit))
		}
		const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
		return outcome.ok
			? {
					...outcome,
					reply: { ...outcome.reply, ...usage, response_started_at: assistantMessage.timestamp },
				}
			: { ...outcome, error: { ...outcome.error, model_usage: usage } }
	})

/** Seal an operation before it has any durable submission, without aborting accepted work. */
export const closeUnsubmittedPiDurableTurn = Effect.fn("PiDurableEngine.closeUnsubmitted")(
	function* (
		backend: PiDurableBackend,
		operationId: string,
		cancel: (operationId: string) => void,
	): Effect.fn.Return<boolean> {
		return yield* backend.withLock(
			Effect.promise(async () => {
				if ((await submissionOf(await backend.pi(), operationId)) !== undefined) {
					return false
				}
				cancel(operationId)
				return true
			}),
		)
	},
)

export const recoverPiDurableTurn = Effect.fn("PiDurableEngine.recoverTurn")(function* (
	backend: PiDurableBackend,
	operationId: string,
	segment?: number,
): Effect.fn.Return<HarnessTurnOutcome | null> {
	let underWay = admissionsOf(backend).get(operationId)
	while (underWay !== undefined && underWay.size > 0) {
		yield* Effect.forEach([...underWay], Deferred.await, { discard: true })
		underWay = admissionsOf(backend).get(operationId)
	}
	const probe = yield* backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			if (segment !== undefined) {
				const usage = await enterTurnUsageSegment(pi, operationId, segment)
				if (usage !== undefined) {
					return usage
				}
			}
			if ((await submissionOf(pi, operationId)) !== undefined) {
				if (segment !== undefined && !backend.isCancelled(operationId)) {
					backend.enterPreviewSegment?.(operationId, segment)
				}
				return "submitted" as const
			}
			return backend.isCancelled(operationId) ? ("cancelled" as const) : ("absent" as const)
		}),
	)
	if (typeof probe === "object") {
		return { ok: "paused", calls: [], pause_usage: probe }
	}
	if (probe === "absent") {
		return null
	}
	if (probe === "cancelled") {
		return { ok: false, error: { _tag: "TurnInterrupted" } }
	}
	return yield* observeAdmittedPiTurn(backend, operationId, "unknown", segment)
})

export const runPiDurableTurn = Effect.fn("PiDurableEngine.runTurn")(function* (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.fn.Return<HarnessTurnOutcome> {
	const operationId = request.operationId
	const conflict = subagentCredentialConflict(request, request.subagents)
	if (conflict !== undefined) {
		return failedHarnessTurn("subagent_credential_conflict", conflict, true)
	}
	if (hasImages(request.images)) {
		const refusal = imageRefusal(
			backend.model?.(request.provider, request.modelId),
			request.provider,
			request.modelId,
			userInput(request.text, request.images),
		)
		if (refusal !== undefined) {
			return failedHarnessTurn(refusal.error_type, refusal.message, true)
		}
	}
	const admitted = yield* admitPiTurn(backend, request)
	if (admitted === "missing_model_credential") {
		return unavailableModelCredential()
	}
	if (admitted === "missing_key") {
		const fallbackCheck = checkCatalogProviderCredentials(request.provider, { env: {} })
		const message =
			backend.missingCredentialsMessage?.(request.provider) ??
			(fallbackCheck.ok
				? `Missing credentials for provider "${request.provider}".`
				: fallbackCheck.message)
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "missing_api_key_error",
				message,
				terminal: false,
			},
		}
	}
	if (!admitted) {
		return { ok: false, error: { _tag: "TurnInterrupted" } }
	}
	if (admitted === "turn_conflict") {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "turn_operation_conflict",
				message: "Each turn has one operation. Retry using the original turn and operation ID.",
				terminal: true,
			},
		}
	}

	return yield* observeAdmittedPiTurn(backend, operationId, request.provider)
})
