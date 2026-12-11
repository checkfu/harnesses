import * as Schema from "effect/Schema"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import type { Result } from "@opencode/plugin/promise/tool"
import type { HarnessParkedCall, HarnessTurnRequest } from "./TurnContract.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/Tools.ts"
import { modelToolContent, modelToolText } from "./HarnessTools.ts"
import type { HarnessToolHost, HarnessToolOutcome } from "./HarnessTools.ts"
import { nativeOperationId } from "./HarnessTurn.ts"
import type { HarnessParkedOutcome } from "./HarnessTurn.ts"
import { openCodeImageFingerprint, openCodeProviderToolId } from "./OpenCodeImageResults.ts"
import type { OpenCodeToolResult } from "./OpenCodeImageResults.ts"

type DurableStorage = WorkerObjectState["storage"]
type Storage = Pick<DurableStorage, "transactionSync"> & {
	readonly kv: Pick<DurableStorage["kv"], "get" | "put">
}

type ToolCheckpoint = {
	readonly operation: string
	readonly nativeId: string
	readonly call: WorkspaceToolCall
	readonly action: HarnessParkedCall
	readonly result?: WorkspaceToolResult
}

type Segment =
	| { readonly number: number; readonly status: "running" }
	| { readonly number: number; readonly status: "cancelled" }
	| {
			readonly number: number
			readonly status: "paused"
			readonly markers: ReadonlyArray<string>
			readonly outcome: HarnessParkedOutcome
	  }

const ACTIVE = "checkfu/opencode/active-operation"
const markerPrefix = "checkfu-opencode-tool:"
const segmentKey = (operation: string) => `checkfu/opencode/segment:${operation}`
const compactionOwnerKey = (id: string) => `checkfu/opencode/compaction-owner:${id}`
const markerKey = (marker: string) => `checkfu/opencode/marker:${marker}`
const nativeId = (operation: string, number: number) =>
	number === 1 ? nativeOperationId(operation) : `${nativeOperationId(operation)}-segment-${number}`
const resumeInput = "Resume the previous managed tool exchange."

export const openCodeOperationOf = (messageId: string | undefined) => {
	const turn = messageId?.match(/^msg_turn-([1-9][0-9]*)(?:-segment-[1-9][0-9]*)?$/u)?.[1]
	return turn === undefined ? undefined : `turn:${turn}`
}

export const cancelOpenCodeOperation = (storage: Storage, operation: string) => {
	const key = segmentKey(operation)
	const number = storage.kv.get<Segment>(key)?.number ?? 1
	storage.kv.put<Segment>(key, { status: "cancelled", number })
	return nativeId(operation, number)
}
const waitForNativeStop = () => new Promise<never>(() => {})

export const openCodeToolContent = (
	result: WorkspaceToolResult,
	truncated?: true,
): NonNullable<Result["content"]> => {
	if (!result.content.some((part) => part.type === "image")) {
		return modelToolText(result, truncated)
	}
	return modelToolContent(result, truncated).map((part) =>
		part.type === "text"
			? part
			: { type: "file", mime: part.mimeType, uri: `data:${part.mimeType};base64,${part.data}` },
	)
}

const markerOf = ({ result }: OpenCodeToolResult): string | undefined => {
	const value =
		typeof result.value === "string"
			? result.value
			: result.type === "content" && result.value.length === 1 && result.value[0]?.type === "text"
				? result.value[0].text
				: undefined
	return value?.startsWith(markerPrefix) === true ? value : undefined
}

type RecoveredTool = Extract<HarnessToolOutcome, { kind: "result" }>
const interruptedResult = Schema.is(
	Schema.Struct({
		type: Schema.Literal("error"),
		value: Schema.Struct({ error: Schema.Struct({ type: Schema.Literal("aborted") }) }),
	}),
)
const hasToolInput = Schema.is(Schema.JsonObject)

export const recoverOpenCodeTools = async (
	request: Pick<SessionRequest, "messages">,
	boundary: string,
	messageOwner: (id: string | undefined) => string | undefined,
	recover: (owner: string, call: WorkspaceToolCall) => Promise<RecoveredTool | undefined>,
): Promise<
	{ assistant?: string; recovered: ReadonlyMap<OpenCodeToolResult, RecoveredTool> } | undefined
> => {
	let owner: string | undefined
	let assistant: Extract<SessionRequest["messages"][number], { role: "assistant" }> | undefined
	let lastToolAssistant: string | undefined
	const activeRecoveries = new Set<string>()
	const recovered = new Map<OpenCodeToolResult, RecoveredTool>()
	for (const message of request.messages) {
		if (message.role === "user") {
			const origin = messageOwner(message.id)
			if (origin !== undefined) {
				owner = origin
				assistant = undefined
			}
		} else if (message.role === "assistant") {
			assistant = message
		} else if (message.role === "tool" && owner !== undefined && assistant?.id !== undefined) {
			if (owner === boundary) {
				lastToolAssistant = assistant.id
			}
			for (const part of message.content) {
				if (!interruptedResult(part.result)) {
					continue
				}
				const calls = assistant.content.filter(
					(entry) => entry.type === "tool-call" && entry.id === part.id && entry.name === part.name,
				)
				const call = calls[0]
				if (calls.length !== 1 || call?.type !== "tool-call" || !hasToolInput(call.input)) {
					if (owner !== boundary) {
						continue
					}
					throw new Error("OpenCode could not identify the interrupted tool call.")
				}
				const outcome = await recover(owner, {
					id: `${assistant.id}:${part.id}`,
					name: part.name,
					arguments: call.input,
				})
				if (outcome === undefined) {
					if (owner !== boundary) {
						continue
					}
					throw new Error("OpenCode could not recover the interrupted tool receipt.")
				}
				recovered.set(part, outcome)
				if (owner === boundary) {
					activeRecoveries.add(assistant.id)
				}
			}
		}
	}
	if (recovered.size === 0) {
		return undefined
	}
	return {
		recovered,
		...(lastToolAssistant !== undefined && activeRecoveries.has(lastToolAssistant)
			? { assistant: lastToolAssistant }
			: {}),
	}
}

export const openCodeToolPauses = (storage: Storage, tools: HarnessToolHost) => {
	const gates = new Map<string, PromiseWithResolvers<ReadonlyArray<string>>>()
	const segment = (operation: string) => storage.kv.get<Segment>(segmentKey(operation))
	const checkpoint = (marker: string) => storage.kv.get<ToolCheckpoint>(markerKey(marker))
	const active = () => storage.kv.get<string>(ACTIVE)
	const ownsRequest = (operation: string, message: string) => {
		const current = segment(operation)
		return (
			active() === operation &&
			current?.status === "running" &&
			message === `msg_${nativeId(operation, current.number)}`
		)
	}
	const messageOwner = (id: string | undefined) =>
		id === undefined || openCodeOperationOf(id) !== undefined
			? id
			: storage.kv.get<string>(compactionOwnerKey(id))
	const requestMessageId = ({ messages }: Pick<SessionRequest, "messages">) => {
		const boundary = messages.findLast(
			({ role, id }) => role === "user" && messageOwner(id) !== undefined,
		)
		return messageOwner(boundary?.id)
	}
	const getGate = (operation: string) => {
		let gate = gates.get(operation)
		if (gate === undefined) {
			gate = Promise.withResolvers<ReadonlyArray<string>>()
			gates.set(operation, gate)
		}
		return gate
	}
	const protect = async (
		request: Pick<SessionRequest, "messages">,
		recovered?: ReadonlyMap<OpenCodeToolResult, RecoveredTool>,
	) => {
		const operation = active()
		const origin = openCodeOperationOf(requestMessageId(request))
		const owner = origin ?? operation
		const current = owner === undefined ? undefined : segment(owner)
		if (current?.status === "cancelled") {
			throw new Error("OpenCode attempted to wake a cancelled operation.")
		}
		if (current?.status === "paused") {
			return waitForNativeStop()
		}
		const pending = new Set<string>()
		const imageErrors = new Set<OpenCodeToolResult>()
		request.messages = request.messages.flatMap<SessionRequest["messages"][number]>((message) => {
			if (message.metadata?.["notice"] === "restart") {
				return []
			}
			if (
				message.role === "user" &&
				/^msg_turn-[1-9][0-9]*-segment-[1-9][0-9]*$/u.test(message.id ?? "")
			) {
				return []
			}
			if (message.role !== "tool") {
				return [message]
			}
			const content = message.content.map((part): OpenCodeToolResult => {
				const repair = recovered?.get(part)
				const marker = markerOf(part)
				const saved = marker === undefined ? undefined : checkpoint(marker)
				if (saved !== undefined && saved.nativeId !== part.id) {
					throw new Error("OpenCode managed tool checkpoint has a mismatched native tool ID.")
				}
				if (marker !== undefined && saved !== undefined && saved.result === undefined) {
					if (operation === undefined || saved.operation !== operation) {
						throw new Error("An unresolved OpenCode tool belongs to another turn.")
					}
					pending.add(marker)
					return part
				}
				const result = repair?.result ?? saved?.result
				if (result === undefined) {
					return part
				}
				const content = openCodeToolContent(result, repair?.truncated)
				const restored: OpenCodeToolResult = {
					...part,
					result:
						typeof content === "string"
							? { type: result.isError ? "error" : "text", value: content }
							: { type: "content", value: content },
				}
				if (typeof content !== "string" && result.isError) {
					imageErrors.add(restored)
				}
				return restored
			})
			return [Object.assign(message, { content })]
		})
		if (operation !== undefined && pending.size > 0) {
			getGate(operation).resolve([...pending])
			return waitForNativeStop()
		}
		// Media and error are exclusive in the pinned OpenCode result type. Carry
		// the error separately from the transcript, including through compaction.
		if (imageErrors.size === 0) {
			return undefined
		}
		const errors: Array<string> = []
		const ids = new Set([...imageErrors].map((part) => openCodeProviderToolId(part.id)))
		const seen = new Map<string, boolean>()
		for (const message of request.messages) {
			if (message.role !== "tool") {
				continue
			}
			for (const part of message.content) {
				const id = openCodeProviderToolId(part.id)
				if (part.result.type !== "content" || !ids.has(id)) {
					continue
				}
				const key = await openCodeImageFingerprint(id, part.result.value)
				const isError = imageErrors.has(part)
				if (key === undefined) {
					if (isError) {
						throw new Error("OpenCode could not identify an image tool result.")
					}
					continue
				}
				if (seen.has(key) && (isError || seen.get(key))) {
					throw new Error("OpenCode found ambiguous image tool results.")
				}
				seen.set(key, isError)
				if (isError) {
					errors.push(key)
				}
			}
		}
		return errors
	}
	return {
		active,
		nativeId: (operation: string) => nativeId(operation, segment(operation)?.number ?? 1),
		ownsRequest,
		requestMessageId,
		messageOwner,
		recordCompactionOwner: (checkpointId: string, boundary: string) => {
			const operation = openCodeOperationOf(boundary)
			if (operation === undefined || !ownsRequest(operation, boundary)) {
				throw new Error("OpenCode compaction belongs to an inactive turn segment.")
			}
			storage.kv.put(compactionOwnerKey(checkpointId), boundary)
		},
		protect,
		paused: (operation: string) => {
			const current = segment(operation)
			return current?.status === "paused" ? current.outcome : undefined
		},
		isBlocked: () => {
			const operation = active()
			const current = operation === undefined ? undefined : segment(operation)
			return current?.status === "paused" || current?.status === "cancelled"
		},
		watch: (operation: string) => getGate(operation).promise,
		unwatch: (operation: string) => gates.delete(operation),
		record: (
			operation: string,
			original: string,
			call: WorkspaceToolCall,
			action: HarnessParkedCall,
		) => {
			const marker = markerPrefix + crypto.randomUUID()
			storage.kv.put<ToolCheckpoint>(markerKey(marker), {
				operation,
				nativeId: original,
				call,
				action,
			})
			return marker
		},
		park: (
			operation: string,
			markers: ReadonlyArray<string>,
			model_usage: HarnessParkedOutcome["model_usage"],
		): HarnessParkedOutcome => {
			const calls = markers.map((marker) => {
				const saved = checkpoint(marker)
				if (saved === undefined) {
					throw new Error("OpenCode could not park an unknown tool.")
				}
				return saved.action
			})
			const outcome: HarnessParkedOutcome = {
				ok: "paused",
				calls,
				...(model_usage === undefined ? {} : { model_usage }),
			}
			storage.kv.put<Segment>(segmentKey(operation), {
				status: "paused",
				number: segment(operation)?.number ?? 1,
				markers,
				outcome,
			})
			return outcome
		},
		cancel: (operation: string) => cancelOpenCodeOperation(storage, operation),
		prepare: async (
			request: HarnessTurnRequest,
			signal: AbortSignal,
			stop: (id: string) => Promise<boolean>,
		) => {
			const operation = request.operationId
			const current = segment(operation)
			signal.throwIfAborted()
			if (current?.status === "cancelled") {
				return undefined
			}
			if (current?.status === "paused") {
				for (const marker of current.markers) {
					const saved = checkpoint(marker)
					if (saved === undefined) {
						throw new Error("OpenCode lost a managed tool checkpoint.")
					}
					if (saved.result !== undefined) {
						continue
					}
					const result = await tools.call(request, saved.call, signal)
					signal.throwIfAborted()
					if (result.kind === "paused") {
						if (result.action.tool_use_id !== saved.action.tool_use_id) {
							storage.transactionSync(() => {
								storage.kv.put<ToolCheckpoint>(markerKey(marker), {
									...saved,
									action: result.action,
								})
								const calls = current.markers.flatMap((id) => {
									const entry = checkpoint(id)
									return entry === undefined || entry.result !== undefined ? [] : [entry.action]
								})
								storage.kv.put<Segment>(segmentKey(operation), {
									...current,
									outcome: { ok: "paused", calls },
								})
							})
						}
						return undefined
					}
					storage.kv.put<ToolCheckpoint>(markerKey(marker), {
						...saved,
						result: {
							...result.result,
							content: modelToolContent(result.result, result.truncated),
						},
					})
				}
				await stop(nativeId(operation, current.number))
				signal.throwIfAborted()
			}
			const number = current?.status === "paused" ? current.number + 1 : (current?.number ?? 1)
			storage.transactionSync(() => {
				storage.kv.put(ACTIVE, operation)
				storage.kv.put<Segment>(segmentKey(operation), { status: "running", number })
			})
			return {
				operation: nativeId(operation, number),
				text: number === 1 ? request.text : resumeInput,
				first: number === 1,
			}
		},
	}
}
