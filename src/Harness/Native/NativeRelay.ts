import * as Equal from "effect/Equal"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import type { WorkerObjectState } from "../../Protocol/Cloudflare.ts"
import { toolDeclarationsExceedBudget } from "../../Protocol/Limits.ts"
import { truncateText } from "../../Protocol/TextBounds.ts"
import {
	antigravityFunctionPrefix,
	antigravityToolAliases,
	NATIVE_RELAY_ORIGIN,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPT_HEADER,
	NativeInlineToolContentPart,
	NativeInlineToolRequest,
	NativeInlineToolResponse,
	NativeObservedTool,
	NativeStepWireResult,
	NativeTranscriptAppend,
	NativeTranscriptKey,
	nativeToolAliases,
	managedStepPrompt,
} from "../../Protocol/Native.ts"
import {
	antigravityDisabledNativeTools,
	claudeDisabledNativeTools,
	codexDisabledNativeTools,
	grokDisabledNativeTools,
} from "../../Protocol/NativeToolAllowlists.ts"
import type { NativeStepRequest, NativeStepResult } from "../../Protocol/Native.ts"
import {
	ProtocolError,
	ProtocolErrorCode,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server"
import * as Schema from "effect/Schema"
import type { ModelUsageRecorder } from "../../Pi/ModelUsageCalls.ts"
import { makeModelReceiptCheckpoint } from "../ModelReceiptCheckpoint.ts"
import type { ModelReceiptStorage } from "../ModelReceiptCheckpoint.ts"
import { stoppedAfterProviderRefusal } from "../ProviderModelUsage.ts"
import type { MeteredReplyEnding } from "../ProviderModelUsage.ts"
import type { createCheckfuMcpHandler } from "./CheckfuMcp.ts"
import { makeNativeModel } from "./NativeModel.ts"
import type { NativeModelBinding, NativeModelScope } from "./NativeModel.ts"
import { makeNativeChat } from "./NativeChat.ts"
import type { NativeChatBinding } from "./NativeChat.ts"
import { readNativeBody } from "./NativeBody.ts"
import type { RuntimeResponsePreview } from "../TurnPreviews.ts"

type ObjectStorage = WorkerObjectState["storage"]
type RelayStorage = ModelReceiptStorage &
	Pick<ObjectStorage, "transactionSync"> & {
		readonly sql: {
			readonly exec: (query: string, ...bindings: ReadonlyArray<string | null>) => Iterable<object>
		}
	}

const pendingModelReceipt = "native-pending-model-receipt"
const MAX_STEP_RECEIPT_BYTES = 128 * 1024

type LeaseStep = Omit<NativeStepRequest, "relayToken"> & {
	readonly nativeTools?: boolean
	readonly allowWebSearch?: boolean
	readonly resumeNativeSession?: boolean
}

interface Lease {
	readonly token: string
	readonly step: LeaseStep
	readonly storedSession: string | undefined
	readonly binding: NativeModelBinding | NativeChatBinding
	readonly fetchModel: ReturnType<typeof makeNativeModel>
	readonly signal: AbortSignal
	readonly observed: NativeModelScope["observed"]
	readonly pricing: NativeModelScope["pricing"]
	readonly outputTokenLimit?: number | undefined
	readonly toolContent?: NativeModelScope["toolContent"]
	readonly inputImageCount?: number
	readonly startPreview?: () => RuntimeResponsePreview | undefined
	readonly receipt?: {
		readonly token: string
		readonly record: (result: NativeStepResult) => Promise<void>
	}
	readonly checkfuMcp?: ReturnType<typeof createCheckfuMcpHandler>
	readonly executeTool?: (
		call: typeof NativeInlineToolRequest.Type,
		signal: AbortSignal,
	) => Promise<typeof NativeInlineToolResponse.Type>
	readonly inlineMcpResults: Map<
		string,
		{
			readonly content: ReadonlyArray<typeof NativeInlineToolContentPart.Type>
			readonly isError: boolean
		}
	>
	readonly noteLatestToolResultId: (id: string) => void
	readonly onInlineContinuationDispatch?: (toolResultId: string) => void
	readonly recordObservedTool?: (tool: typeof NativeObservedTool.Type) => void
	readonly tools: ReturnType<typeof nativeToolAliases>
}

const decodeAppend = Schema.decodeUnknownSync(Schema.fromJsonString(NativeTranscriptAppend))
const decodeInlineTool = Schema.decodeUnknownSync(Schema.fromJsonString(NativeInlineToolRequest), {
	onExcessProperty: "error",
})
const decodeObservedTool = Schema.decodeUnknownSync(Schema.fromJsonString(NativeObservedTool), {
	onExcessProperty: "error",
})
const decodeStepReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(NativeStepWireResult), {
	onExcessProperty: "error",
})
const decodeKey = Schema.decodeUnknownSync(Schema.fromJsonString(NativeTranscriptKey))
const decodeMcpRequest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const decodeEntryRow = Schema.decodeUnknownSync(Schema.Struct({ entry: Schema.String }))
const transcriptEncoder = new TextEncoder()
const isCall = Schema.is(
	Schema.Struct({
		name: Schema.String,
		arguments: Schema.optionalKey(Schema.JsonObject),
		_meta: Schema.Struct({ "claudecode/toolUseId": Schema.String }),
	}),
)
const empty = (status: number) => new Response(null, { status })

const appendThinking = (previous: string | undefined, next: string): string => {
	if (previous === undefined) return next
	const remaining = MAX_THINKING_TEXT_LENGTH - previous.length - 2
	if (remaining <= 0) return previous
	const chunk = truncateText(next, remaining)
	return chunk === "" ? previous : `${previous}\n\n${chunk}`
}

const transcriptResponse = (entries: Array<string>) => {
	if (entries.length === 0) {
		return Response.json(null)
	}
	let index = 0
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				const entry = entries[index]
				if (entry === undefined) {
					controller.enqueue(transcriptEncoder.encode("]"))
					controller.close()
					return
				}
				controller.enqueue(transcriptEncoder.encode((index === 0 ? "[" : ",") + entry))
				entries[index] = ""
				index += 1
			},
			cancel() {
				entries.length = 0
			},
		}),
		{ headers: { "content-type": "application/json" } },
	)
}

const leaseBody = async (request: Request, lease: Lease, maxBytes?: number): Promise<string> => {
	const signal = AbortSignal.any([request.signal, lease.signal])
	const text = await readNativeBody(request, signal, maxBytes)
	if (text === null) {
		throw new Error("The native request exceeded the configured size.")
	}
	return text
}

const mcp = async (request: Request, lease: Lease, current: () => boolean) => {
	if (request.method !== "POST") {
		return empty(405)
	}
	const message = decodeMcpRequest(await leaseBody(request, lease))
	if (!current()) {
		return empty(404)
	}
	const server = new Server({ name: "checkfu", version: "1" }, { capabilities: { tools: {} } })
	server.setRequestHandler("tools/list", () => ({
		tools: lease.tools.map(({ name, alias, description, parameters }) => ({
			name: alias,
			description: `Checkfu tool ${name}. ${description}`,
			inputSchema: { ...parameters, type: "object" },
		})),
	}))
	server.setRequestHandler("tools/call", ({ params }) => {
		if (!current() || !isCall(params)) {
			throw new ProtocolError(ProtocolErrorCode.InvalidParams, "No retained result for this call")
		}
		const callId = params._meta["claudecode/toolUseId"]
		const inline = lease.inlineMcpResults.get(callId)
		if (inline !== undefined) {
			lease.inlineMcpResults.delete(callId)
			return {
				content: [...inline.content],
				isError: inline.isError,
			}
		}
		const result = lease.step.results.at(-1)
		if (
			result === undefined ||
			!lease.tools.some(({ alias, name }) => alias === params.name && name === result.name) ||
			callId !== result.id ||
			!Equal.equals(result.arguments, params.arguments ?? {})
		) {
			throw new ProtocolError(ProtocolErrorCode.InvalidParams, "No retained result for this call")
		}
		const content = lease.toolContent?.get(result.id)?.content
		return {
			content: content ?? [{ type: "text", text: result.text }],
			isError: result.isError,
		}
	})
	// Claude opens a fresh legacy connection on every resumed step and accepts JSON replies.
	const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
	try {
		await server.connect(transport)
		const answer = await transport.handleRequest(request, { parsedBody: message })
		return current() ? answer : empty(404)
	} finally {
		await server.close()
	}
}

export const makeNativeRelay = (options: {
	readonly session: string
	readonly storage: RelayStorage
	readonly record: ModelUsageRecorder
}) => {
	const { storage, session, record } = options
	let admitted: Lease | undefined
	let tableReady = false
	const receipts = makeModelReceiptCheckpoint(storage, pendingModelReceipt, record)
	const ensureTable = () => {
		if (tableReady) {
			return
		}
		storage.sql.exec(`CREATE TABLE IF NOT EXISTS native_transcript (
			ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
			session TEXT NOT NULL,
			entry_id TEXT,
			entry TEXT NOT NULL,
			UNIQUE (session, entry_id)
		)`)
		storage.sql.exec(
			"CREATE INDEX IF NOT EXISTS native_transcript_order ON native_transcript (session, ordinal)",
		)
		tableReady = true
	}
	const matching = (lease: Lease, key: typeof NativeTranscriptKey.Type) =>
		key.sessionId === lease.storedSession && key.subpath === undefined

	return {
		recoverUsage: async () => {
			if (admitted === undefined) {
				await receipts.recover()
			}
		},
		open: (
			lease: Omit<
				Lease,
				"token" | "fetchModel" | "tools" | "inlineMcpResults" | "noteLatestToolResultId"
			>,
		) => {
			if (admitted !== undefined) {
				throw new Error("The native engine already has an admitted step.")
			}
			const tools = nativeToolAliases(lease.step.tools)
			const offered =
				lease.step.harness === "grok-build"
					? ["GetMcpTools", "CallMcpTool"]
					: lease.step.harness === "antigravity"
						? [
								...antigravityToolAliases(lease.step.tools).map(
									({ alias }) => antigravityFunctionPrefix + alias,
								),
								...(toolDeclarationsExceedBudget(lease.step.tools)
									? ["call_mcp_tool", "read_resource"]
									: []),
							]
						: tools.map(({ alias }) =>
								lease.step.harness === "claude-code" ? `mcp__checkfu__${alias}` : alias,
							)
			const names = new Set(lease.step.tools.length === 0 ? [] : offered)
			const token = crypto.randomUUID()
			let completed: RuntimeResponsePreview | undefined
			let response: symbol | undefined
			let ending: MeteredReplyEnding | undefined
			let thinking: string | undefined
			let credentialRejected = false
			let imagesRejected = false
			const g2Native =
				(lease.step.harness === "claude-code" ||
					lease.step.harness === "codex" ||
					lease.step.harness === "grok-build" ||
					lease.step.harness === "antigravity") &&
				lease.step.nativeTools === true
			const disabledNativeTools =
				g2Native &&
				lease.step.disabledBuiltins !== undefined &&
				lease.step.disabledBuiltins.length > 0
					? lease.step.harness === "claude-code"
						? claudeDisabledNativeTools(lease.step.disabledBuiltins)
						: lease.step.harness === "codex"
							? codexDisabledNativeTools(lease.step.disabledBuiltins)
							: lease.step.harness === "grok-build"
								? grokDisabledNativeTools(lease.step.disabledBuiltins)
								: antigravityDisabledNativeTools(lease.step.disabledBuiltins)
					: undefined
			const deduplicateResumedHistory =
				lease.step.harness === "claude-code" && lease.step.resumeNativeSession === true
			const previousToolResultId = lease.step.results.at(-1)?.id
			let latestToolResultId = previousToolResultId
			const stepResults =
				lease.step.harness === "claude-code" && lease.step.results.length > 0
					? lease.step.results.flatMap((result) => {
							const alias = tools.find(({ name }) => name === result.name)?.alias
							return alias === undefined
								? []
								: [
										{
											id: result.id,
											name: `mcp__checkfu__${alias}`,
											arguments: result.arguments,
											text: result.text,
											isError: result.isError,
										},
									]
						})
					: undefined
			const scope: NativeModelScope = {
				session,
				turn: lease.step.turn,
				model: lease.step.model,
				pricing: lease.pricing,
				outputTokenLimit: lease.outputTokenLimit,
				history: lease.step.history,
				toolContent: lease.toolContent,
				latestToolResultId: () => latestToolResultId,
				...(stepResults === undefined || stepResults.length === 0 ? {} : { stepResults }),
				...(g2Native
					? {
							allowNativeTools: true,
							allowWebSearch: lease.step.allowWebSearch === true,
							...(disabledNativeTools === undefined ? {} : { disabledNativeTools }),
							...(deduplicateResumedHistory ? { deduplicateResumedHistory: true } : {}),
						}
					: {}),
				...(lease.inputImageCount === undefined
					? {}
					: {
							inputImages: {
								count: lease.inputImageCount,
								prompt:
									lease.binding.format === "chat-completions"
										? managedStepPrompt(lease.step)
										: lease.step.input,
								...(lease.binding.format === "chat-completions"
									? { alternatePrompt: lease.step.input }
									: {}),
								rejected: () => imagesRejected,
								reject: () => {
									imagesRejected = true
								},
							},
						}),
				names,
				active: () => admitted?.token === token && !lease.signal.aborted,
				signal: lease.signal,
				checkpoint: receipts.checkpoint,
				onDispatch: (toolResultId) => {
					if (toolResultId !== undefined && toolResultId !== previousToolResultId) {
						lease.onInlineContinuationDispatch?.(toolResultId)
					}
				},
				record: {
					begin: record.begin,
					settle: receipts.settle,
				},
				observed: lease.observed,
				rejectedCredential: () => {
					credentialRejected = true
				},
				startResponse: () => {
					const started = Symbol()
					response = started
					ending = undefined
					let text = ""
					let full = false
					return {
						reasoning: (delta) => {
							if (full || response !== started) return
							const remaining = MAX_THINKING_TEXT_LENGTH - text.length
							text += truncateText(delta, remaining)
							full = delta.length >= remaining
						},
						complete: (observed) => {
							if (response === started) {
								ending = observed
								if (observed.type === "refusal") {
									thinking = undefined
								} else if (text !== "") {
									thinking = appendThinking(thinking, text)
								}
							}
						},
					}
				},
				startPreview: () => {
					completed = undefined
					const preview = lease.startPreview?.()
					return preview === undefined
						? undefined
						: {
								...preview,
								complete: () => {
									completed = preview
								},
							}
				},
			}
			const fetchModel =
				lease.binding.format === "chat-completions"
					? makeNativeChat(
							lease.binding,
							scope,
							lease.step.harness === "grok-build"
								? "grok-build"
								: lease.step.harness === "antigravity"
									? "antigravity"
									: false,
							lease.step.effort,
						)
					: makeNativeModel(lease.binding, scope)
			const current = {
				...lease,
				token,
				tools,
				inlineMcpResults: new Map(),
				noteLatestToolResultId: (id: string) => {
					latestToolResultId = id
				},
				fetchModel: async (request: Request) => {
					if (imagesRejected) return new Response(null, { status: 422 })
					if (ending?.type === "refusal") return stoppedAfterProviderRefusal()
					return fetchModel(request)
				},
			} satisfies Lease
			admitted = current
			return {
				token: current.token,
				ending: () => ending,
				thinking: () => thinking,
				credentialRejected: () => credentialRejected,
				imagesRejected: () => imagesRejected,
				previewOrigin: (text: string) =>
					completed?.matches(text) === true ? completed.startedAt : undefined,
				close: () => {
					if (admitted === current) {
						admitted = undefined
					}
				},
			}
		},
		fetch: async (request: Request): Promise<Response> => {
			const lease = admitted
			const url = new URL(request.url)
			const privateAntigravityPath =
				lease?.step.harness === "antigravity" &&
				url.pathname === `/model/${lease.token}/v1/chat/completions`
			if (
				url.origin !== NATIVE_RELAY_ORIGIN ||
				lease === undefined ||
				lease.signal.aborted ||
				(!privateAntigravityPath &&
					request.headers.get("authorization") !== `Bearer ${lease.token}`)
			) {
				return empty(404)
			}
			if (url.search !== "" && (url.pathname !== "/v1/messages" || url.search !== "?beta=true")) {
				return empty(404)
			}
			try {
				if (url.pathname === "/mcp") {
					if (lease.checkfuMcp !== undefined) {
						return await lease.checkfuMcp.fetch(request)
					}
					if (lease.step.harness === "claude-code") {
						return await mcp(request, lease, () => admitted === lease && !lease.signal.aborted)
					}
					return empty(404)
				}
				if (request.method !== "POST") {
					return empty(405)
				}
				if (url.pathname === "/step-receipt") {
					const receipt = lease.receipt
					if (
						receipt === undefined ||
						request.headers.get(NATIVE_STEP_RECEIPT_HEADER) !== receipt.token
					) {
						return empty(404)
					}
					const { protocol, ...result } = decodeStepReceipt(
						await leaseBody(request, lease, MAX_STEP_RECEIPT_BYTES),
					)
					if (protocol !== NATIVE_STEP_PROTOCOL || admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					await receipt.record(result)
					return empty(204)
				}
				if (url.pathname === "/observed-tool") {
					if (
						lease.recordObservedTool === undefined ||
						admitted !== lease ||
						lease.signal.aborted
					) {
						return empty(404)
					}
					const tool = decodeObservedTool(await leaseBody(request, lease, MAX_STEP_RECEIPT_BYTES))
					if (admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					lease.recordObservedTool(tool)
					return empty(204)
				}
				if (url.pathname === "/checkfu-tool") {
					if (lease.executeTool === undefined || admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					const call = decodeInlineTool(await leaseBody(request, lease, MAX_STEP_RECEIPT_BYTES))
					if (admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					const outcome = await lease.executeTool(
						call,
						AbortSignal.any([request.signal, lease.signal]),
					)
					if (admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					if (outcome.kind === "result") {
						lease.noteLatestToolResultId(call.id)
						if (lease.step.harness === "claude-code") {
							lease.inlineMcpResults.set(call.id, {
								content: outcome.content ?? [{ type: "text", text: outcome.text }],
								isError: outcome.isError,
							})
						}
					}
					return Response.json(outcome)
				}
				if (lease.binding.format === "chat-completions") {
					return privateAntigravityPath || url.pathname === "/v1/chat/completions"
						? await lease.fetchModel(request)
						: empty(404)
				}
				const path = lease.binding.format === "openai-responses" ? "/v1/responses" : "/v1/messages"
				if (url.pathname === path) {
					return await lease.fetchModel(request)
				}
				if (url.pathname === "/transcript/append") {
					const { key, entries } = decodeAppend(await leaseBody(request, lease))
					if (!matching(lease, key) || admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					ensureTable()
					storage.transactionSync(() => {
						for (const entry of entries) {
							const uuid = entry["uuid"]
							storage.sql.exec(
								"INSERT OR IGNORE INTO native_transcript(session, entry_id, entry) VALUES (?1, ?2, ?3)",
								key.sessionId,
								typeof uuid === "string" ? uuid : null,
								JSON.stringify(entry),
							)
						}
					})
					await storage.sync()
					return empty(204)
				}
				if (url.pathname === "/transcript/load") {
					const key = decodeKey(await leaseBody(request, lease))
					if (!matching(lease, key) || admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					ensureTable()
					const entries = Array.from(
						storage.sql.exec(
							"SELECT entry FROM native_transcript WHERE session = ?1 ORDER BY ordinal",
							key.sessionId,
						),
						(row) => {
							const { entry } = decodeEntryRow(row)
							decodeEntry(entry)
							return entry
						},
					)
					return transcriptResponse(entries)
				}
				return empty(404)
			} catch {
				return empty(502)
			}
		},
		clear: (storedSession: string) => {
			ensureTable()
			storage.sql.exec("DELETE FROM native_transcript WHERE session = ?1", storedSession)
		},
	}
}
