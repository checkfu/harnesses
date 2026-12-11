import * as Equal from "effect/Equal"
import { MAX_THINKING_TEXT_LENGTH } from "../../Protocol/ProtocolSchemas.ts"
import type { WorkerObjectState } from "../../Protocol/Cloudflare.ts"
import { truncateText } from "../../Protocol/TextBounds.ts"
import {
	NATIVE_RELAY_ORIGIN,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPT_HEADER,
	NativeInlineToolRequest,
	NativeObservedTool,
	NativeStepWireResult,
	NativeTranscriptAppend,
	NativeTranscriptKey,
	nativeToolAliases,
	managedStepPrompt,
} from "../../Protocol/Native.ts"
import type {
	NativeStepRequest,
	NativeStepResult,
	NativeInlineToolContentPart,
	NativeInlineToolResponse,
} from "../../Protocol/Native.ts"
import {
	ProtocolError,
	ProtocolErrorCode,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server"
import * as Schema from "effect/Schema"
import { harnessCapabilities } from "../Capabilities.ts"
import type { ModelUsageRecorder } from "../../Pi/ModelUsageCalls.ts"
import { makeModelReceiptCheckpoint } from "../ModelReceiptCheckpoint.ts"
import type { ModelReceiptStorage } from "../ModelReceiptCheckpoint.ts"
import { stoppedAfterProviderRefusal } from "../ProviderModelUsage.ts"
import type { MeteredReplyEnding } from "../ProviderModelUsage.ts"
import { readHarnessRecord } from "../StoredHarnessRecord.ts"
import type { createCheckfuMcpHandler } from "./CheckfuMcp.ts"
import { makeNativeModel } from "./NativeModel.ts"
import type { NativeModelBinding, NativeModelScope } from "./NativeModel.ts"
import { makeNativeChat } from "./NativeChat.ts"
import type { NativeChatBinding } from "./NativeChat.ts"
import { readNativeBody } from "./NativeBody.ts"
import { NATIVE_HARNESS_SPECS } from "./NativeSpecs.ts"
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
const DEFAULT_REHYDRATE_TIMEOUT_MS = 5000
const DEFAULT_NATIVE_ACTIVE_LEASE_TTL_MS = 15 * 60 * 1000
const MAX_DISPATCHED_MODEL_DIGESTS = 128
export const NATIVE_ACTIVE_LEASE_CURRENT_KEY = "native-active-lease:current"
export const nativeActiveLeaseKey = (operationId: string) => `native-active-lease:${operationId}`

const NonEmpty = Schema.String.check(Schema.isMinLength(1))
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))

const NativeLeaseEnding = Schema.Union([
	Schema.Struct({ type: Schema.Literals(["normal", "output_limit"]) }),
	Schema.Struct({
		type: Schema.Literal("refusal"),
		text: Schema.String,
		truncated: Schema.optionalKey(Schema.Literal(true)),
	}),
])

export const NativeActiveLease = Schema.Struct({
	stepId: Schema.String.check(Schema.isUUID()),
	operationId: NonEmpty,
	segment: PositiveInt,
	turn: PositiveInt,
	relayToken: NonEmpty,
	receiptToken: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
	createdAt: Schema.optionalKey(PositiveInt),
	expiresAt: Schema.optionalKey(PositiveInt),
	ending: Schema.optionalKey(NativeLeaseEnding),
	thinking: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_THINKING_TEXT_LENGTH))),
	credentialRejected: Schema.optionalKey(Schema.Boolean),
	imagesRejected: Schema.optionalKey(Schema.Boolean),
	modelRequestInFlight: Schema.optionalKey(Schema.Literal(true)),
	dispatchedModelDigests: Schema.optionalKey(Schema.Array(Sha256Hex)),
})
export type NativeActiveLease = typeof NativeActiveLease.Type

export interface NativeLeaseState {
	readonly ending?: MeteredReplyEnding | undefined
	readonly thinking?: string | undefined
	readonly credentialRejected?: boolean | undefined
	readonly imagesRejected?: boolean | undefined
	readonly modelRequestInFlight?: boolean | undefined
	readonly dispatchedModelDigests?: ReadonlyArray<string> | undefined
}

export const isNativeActiveLeaseExpired = (lease: NativeActiveLease, now = Date.now()): boolean =>
	lease.expiresAt !== undefined && now >= lease.expiresAt

const readStoredLease = readHarnessRecord(NativeActiveLease)
const readNativeActiveLease = (
	kv: Pick<ObjectStorage["kv"], "get">,
	operationId: string,
): NativeActiveLease | undefined => readStoredLease(kv, nativeActiveLeaseKey(operationId))

export const readCurrentNativeActiveLease = (
	kv: Pick<ObjectStorage["kv"], "get">,
	now = Date.now(),
): NativeActiveLease | undefined => {
	const current = kv.get<unknown>(NATIVE_ACTIVE_LEASE_CURRENT_KEY)
	if (typeof current !== "string" || current.length === 0) {
		return undefined
	}
	const lease = readNativeActiveLease(kv, current)
	if (lease === undefined || lease.operationId !== current) {
		return undefined
	}
	return isNativeActiveLeaseExpired(lease, now) ? undefined : lease
}

const tokenEncoder = new TextEncoder()
const sameSecretToken = (expected: string, supplied: string): boolean => {
	const left = tokenEncoder.encode(expected)
	const right = tokenEncoder.encode(supplied)
	if (left.byteLength !== right.byteLength) {
		return false
	}
	let diff = 0
	for (let i = 0; i < left.byteLength; i += 1) {
		diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
	}
	return diff === 0
}

const extractBearerToken = (request: Request): string | undefined => {
	const auth = request.headers.get("authorization")
	if (auth === null || !auth.startsWith("Bearer ")) {
		return undefined
	}
	const token = auth.slice("Bearer ".length)
	return token.length > 0 ? token : undefined
}

const extractCandidateTokens = (request: Request, url: URL): ReadonlyArray<string> => {
	const tokens: Array<string> = []
	const match = /^\/model\/([^/]+)\/v1\/chat\/completions$/u.exec(url.pathname)
	if (match?.[1] !== undefined) {
		try {
			const decoded = decodeURIComponent(match[1])
			if (decoded.length > 0) {
				tokens.push(decoded)
			}
		} catch {
			// Ignore malformed percent-encoding.
		}
	}
	const bearer = extractBearerToken(request)
	if (bearer !== undefined && !tokens.includes(bearer)) {
		tokens.push(bearer)
	}
	return tokens
}

const raceAbort = (promise: Promise<void>, signal: AbortSignal): Promise<void> => {
	if (signal.aborted) {
		return Promise.resolve()
	}
	return new Promise<void>((resolve) => {
		const onAbort = () => {
			resolve()
		}
		signal.addEventListener("abort", onAbort, { once: true })
		void promise.finally(() => {
			signal.removeEventListener("abort", onAbort)
			resolve()
		})
	})
}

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
		call: NativeInlineToolRequest,
		signal: AbortSignal,
	) => Promise<NativeInlineToolResponse>
	readonly inlineMcpResults: Map<
		string,
		{
			readonly content: ReadonlyArray<NativeInlineToolContentPart>
			readonly isError: boolean
		}
	>
	readonly noteInStepToolResultId: (id: string) => void
	readonly noteTranscriptAppended: () => void
	readonly onInlineContinuationDispatch?: (toolResultIds: ReadonlyArray<string>) => void
	readonly recordObservedTool?: (tool: NativeObservedTool) => void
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
	if (previous === undefined) {
		return next
	}
	const remaining = MAX_THINKING_TEXT_LENGTH - previous.length - 2
	if (remaining <= 0) {
		return previous
	}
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
		tools: lease.tools.map(({ name, alias, description, parameters, readOnlyHint }) => ({
			name: alias,
			description: `Checkfu tool ${name}. ${description}`,
			inputSchema: { ...parameters, type: "object" },
			...(readOnlyHint === true ? { annotations: { readOnlyHint: true } } : {}),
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
		const result = lease.step.results.find((entry) => entry.id === callId)
		if (
			result === undefined ||
			!lease.tools.some(({ alias, name }) => alias === params.name && name === result.name) ||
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
	readonly onMissingLease?: (token: string) => Promise<void>
	readonly rehydrateTimeoutMs?: number
	readonly now?: () => number
	readonly leaseTtlMs?: number
}) => {
	const { storage, session, record } = options
	const rehydrateTimeoutMs = options.rehydrateTimeoutMs ?? DEFAULT_REHYDRATE_TIMEOUT_MS
	const now = options.now ?? Date.now
	const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_NATIVE_ACTIVE_LEASE_TTL_MS
	let admitted: Lease | undefined
	let tableReady = false
	let rehydrating: { readonly token: string; readonly promise: Promise<void> } | undefined
	const leaseWaiters = new Set<() => void>()
	const notifyLeaseWaiters = () => {
		for (const wake of leaseWaiters) {
			wake()
		}
	}
	const waitForAdmitted = (token: string, timeoutMs: number) => {
		let resolved = false
		let timer: ReturnType<typeof setTimeout> | undefined
		let finishWait: (() => void) | undefined
		const promise = new Promise<void>((resolve) => {
			const done = () => {
				if (resolved) {
					return
				}
				resolved = true
				if (timer !== undefined) {
					clearTimeout(timer)
					timer = undefined
				}
				leaseWaiters.delete(check)
				resolve()
			}
			const check = () => {
				if (admitted !== undefined && sameSecretToken(admitted.token, token)) {
					done()
					return
				}
				const persisted = readCurrentNativeActiveLease(storage.kv, now())
				if (persisted === undefined || !sameSecretToken(persisted.relayToken, token)) {
					done()
				}
			}
			finishWait = done
			if (admitted !== undefined && sameSecretToken(admitted.token, token)) {
				done()
				return
			}
			leaseWaiters.add(check)
			timer = setTimeout(done, timeoutMs)
		})
		return {
			promise,
			cancel: () => {
				finishWait?.()
			},
		}
	}
	const ensureLease = async (token: string, signal: AbortSignal): Promise<Lease | undefined> => {
		if (admitted !== undefined) {
			return admitted
		}
		const onMissingLease = options.onMissingLease
		if (onMissingLease === undefined) {
			return undefined
		}
		const persisted = readCurrentNativeActiveLease(storage.kv, now())
		if (persisted === undefined || !sameSecretToken(persisted.relayToken, token)) {
			return undefined
		}
		if (rehydrating === undefined || !sameSecretToken(rehydrating.token, token)) {
			const trigger = async () => {
				const waiter = waitForAdmitted(token, rehydrateTimeoutMs)
				try {
					await onMissingLease(token)
				} catch {
					waiter.cancel()
					return
				}
				await waiter.promise
			}
			const promise = trigger().finally(() => {
				if (rehydrating?.promise === promise) {
					rehydrating = undefined
				}
			})
			rehydrating = { token, promise }
		}
		await raceAbort(rehydrating.promise, signal)
		return admitted
	}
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
		readLease: (operationId: string): NativeActiveLease | undefined => {
			const lease = readNativeActiveLease(storage.kv, operationId)
			return lease === undefined || isNativeActiveLeaseExpired(lease, now()) ? undefined : lease
		},
		readRawLease: (operationId: string): NativeActiveLease | undefined =>
			readNativeActiveLease(storage.kv, operationId),
		writeLease: (lease: NativeActiveLease) => {
			const createdAt = lease.createdAt ?? Math.max(1, Math.trunc(now()))
			const expiresAt = lease.expiresAt ?? createdAt + leaseTtlMs
			const persisted: NativeActiveLease = {
				...lease,
				createdAt,
				expiresAt,
			}
			storage.transactionSync(() => {
				storage.kv.put(nativeActiveLeaseKey(persisted.operationId), persisted)
				storage.kv.put(NATIVE_ACTIVE_LEASE_CURRENT_KEY, persisted.operationId)
			})
		},
		updateLeaseState: (operationId: string, stepId: string, state: NativeLeaseState) => {
			storage.transactionSync(() => {
				const existing = readNativeActiveLease(storage.kv, operationId)
				if (existing === undefined || existing.stepId !== stepId) {
					return
				}
				const next: NativeActiveLease = {
					stepId: existing.stepId,
					operationId: existing.operationId,
					segment: existing.segment,
					turn: existing.turn,
					relayToken: existing.relayToken,
					...(existing.receiptToken === undefined ? {} : { receiptToken: existing.receiptToken }),
					...(existing.createdAt === undefined ? {} : { createdAt: existing.createdAt }),
					...(existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt }),
					...(state.ending === undefined ? {} : { ending: state.ending }),
					...(state.thinking === undefined ? {} : { thinking: state.thinking }),
					...(state.credentialRejected === true ? { credentialRejected: true } : {}),
					...(state.imagesRejected === true ? { imagesRejected: true } : {}),
					...(state.modelRequestInFlight === true ? { modelRequestInFlight: true as const } : {}),
					...(state.dispatchedModelDigests !== undefined && state.dispatchedModelDigests.length > 0
						? { dispatchedModelDigests: state.dispatchedModelDigests }
						: {}),
				}
				storage.kv.put(nativeActiveLeaseKey(operationId), next)
			})
		},
		deleteLease: (operationId: string, stepId?: string) => {
			storage.transactionSync(() => {
				const existing = readNativeActiveLease(storage.kv, operationId)
				if (stepId !== undefined && existing !== undefined && existing.stepId !== stepId) {
					return
				}
				storage.kv.delete(nativeActiveLeaseKey(operationId))
				if (storage.kv.get<unknown>(NATIVE_ACTIVE_LEASE_CURRENT_KEY) === operationId) {
					storage.kv.delete(NATIVE_ACTIVE_LEASE_CURRENT_KEY)
				}
			})
			notifyLeaseWaiters()
		},
		recoverUsage: async () => {
			if (admitted === undefined) {
				await receipts.recover()
			}
		},
		open: (
			lease: Omit<
				Lease,
				| "token"
				| "fetchModel"
				| "tools"
				| "inlineMcpResults"
				| "noteInStepToolResultId"
				| "noteTranscriptAppended"
			> & {
				readonly token?: string
				readonly initialState?: NativeLeaseState
				readonly onStateChange?: (state: NativeLeaseState) => void | Promise<void>
			},
		) => {
			if (admitted !== undefined) {
				throw new Error("The native engine already has an admitted step.")
			}
			const spec = NATIVE_HARNESS_SPECS[lease.step.harness]
			const tools = nativeToolAliases(lease.step.tools)
			const offered = spec.offeredToolNames(lease.step.tools, tools)
			const names = new Set(lease.step.tools.length === 0 ? [] : offered)
			const token = lease.token ?? crypto.randomUUID()
			let completed: RuntimeResponsePreview | undefined
			let response: symbol | undefined
			let ending: MeteredReplyEnding | undefined = lease.initialState?.ending
			let thinking: string | undefined = lease.initialState?.thinking
			let credentialRejected = lease.initialState?.credentialRejected === true
			let imagesRejected = lease.initialState?.imagesRejected === true
			const rehydratedUnfinishedDispatch = lease.initialState?.modelRequestInFlight === true
			const rehydratedDispatchedDigests = new Set<string>(
				lease.initialState?.dispatchedModelDigests ?? [],
			)
			let modelRequestInFlight = rehydratedUnfinishedDispatch
			const dispatchedModelDigests = new Set<string>(rehydratedDispatchedDigests)
			let transcriptAppended = false
			const snapshotState = (): NativeLeaseState => ({
				...(ending === undefined ? {} : { ending }),
				...(thinking === undefined ? {} : { thinking }),
				...(credentialRejected ? { credentialRejected: true } : {}),
				...(imagesRejected ? { imagesRejected: true } : {}),
				...(modelRequestInFlight ? { modelRequestInFlight: true } : {}),
				...(dispatchedModelDigests.size > 0
					? { dispatchedModelDigests: [...dispatchedModelDigests] }
					: {}),
			})
			const notifyState = () => lease.onStateChange?.(snapshotState())
			const g2Native = lease.step.nativeTools === true
			const disabledNativeTools =
				g2Native &&
				lease.step.disabledBuiltins !== undefined &&
				lease.step.disabledBuiltins.length > 0
					? spec.disabledNativeTools(lease.step.disabledBuiltins)
					: undefined
			const deduplicateResumedHistory =
				lease.step.harness === "claude-code" && lease.step.resumeNativeSession === true
			const previousToolResultIds = new Set(lease.step.results.map(({ id }) => id))
			const previousToolResultId = lease.step.results.at(-1)?.id
			let currentBatchResultIds = new Set<string>(
				previousToolResultId === undefined ? [] : [previousToolResultId],
			)
			let batchDispatched = false
			const allowParallelTools =
				g2Native || harnessCapabilities[lease.step.harness].parallelTools === true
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
				...(lease.step.toolHistory === undefined ? {} : { toolHistory: lease.step.toolHistory }),
				toolContent: lease.toolContent,
				inStepToolResultIds: () => new Set(currentBatchResultIds),
				...(stepResults === undefined || stepResults.length === 0 ? {} : { stepResults }),
				...(allowParallelTools ? { allowParallelTools: true } : {}),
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
									void Promise.resolve(notifyState()).catch(() => undefined)
								},
							},
						}),
				names,
				active: () => admitted?.token === token && !lease.signal.aborted,
				signal: lease.signal,
				checkpoint: receipts.checkpoint,
				isModelDispatchBlocked: (digest) =>
					rehydratedUnfinishedDispatch ||
					(digest !== undefined && rehydratedDispatchedDigests.has(digest)),
				beforeModelDispatch: async (digest) => {
					modelRequestInFlight = true
					if (digest !== undefined && dispatchedModelDigests.size < MAX_DISPATCHED_MODEL_DIGESTS) {
						dispatchedModelDigests.add(digest)
					}
					await notifyState()
				},
				onDispatchIds: (ids) => {
					batchDispatched = true
					const inlineIds = ids.filter((id) => !previousToolResultIds.has(id))
					if (inlineIds.length > 0) {
						lease.onInlineContinuationDispatch?.(inlineIds)
					}
				},
				record: {
					begin: record.begin,
					settle: receipts.settle,
				},
				observed: lease.observed,
				rejectedCredential: () => {
					credentialRejected = true
					void Promise.resolve(notifyState()).catch(() => undefined)
				},
				startResponse: () => {
					const started = Symbol()
					response = started
					ending = undefined
					void Promise.resolve(notifyState()).catch(() => undefined)
					let text = ""
					let full = false
					return {
						reasoning: (delta) => {
							if (full || response !== started) {
								return
							}
							const remaining = MAX_THINKING_TEXT_LENGTH - text.length
							text += truncateText(delta, remaining)
							full = delta.length >= remaining
						},
						complete: (observed) => {
							if (response === started) {
								ending = observed
								modelRequestInFlight = false
								if (observed.type === "refusal") {
									thinking = undefined
								} else if (text !== "") {
									thinking = appendThinking(thinking, text)
								}
								return notifyState()
							}
							return undefined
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
					? makeNativeChat(lease.binding, scope, spec.chatHarness ?? false, lease.step.effort)
					: makeNativeModel(lease.binding, scope)
			const current = {
				...lease,
				token,
				tools,
				inlineMcpResults: new Map(),
				noteInStepToolResultId: (id: string) => {
					if (batchDispatched) {
						currentBatchResultIds = new Set([id])
						batchDispatched = false
					} else {
						if (
							previousToolResultId !== undefined &&
							currentBatchResultIds.has(previousToolResultId)
						) {
							currentBatchResultIds.delete(previousToolResultId)
						}
						currentBatchResultIds.add(id)
					}
				},
				noteTranscriptAppended: () => {
					transcriptAppended = true
				},
				fetchModel: async (request: Request) => {
					if (imagesRejected) {
						return new Response(null, { status: 422 })
					}
					if (ending?.type === "refusal") {
						return stoppedAfterProviderRefusal()
					}
					return fetchModel(request)
				},
			} satisfies Lease
			admitted = current
			notifyLeaseWaiters()
			return {
				token: current.token,
				ending: () => ending,
				thinking: () => thinking,
				credentialRejected: () => credentialRejected,
				imagesRejected: () => imagesRejected,
				transcriptAppended: () => transcriptAppended,
				previewOrigin: (text: string) =>
					completed?.matches(text) === true ? completed.startedAt : undefined,
				close: () => {
					if (admitted === current) {
						admitted = undefined
						notifyLeaseWaiters()
					}
				},
			}
		},
		fetch: async (request: Request): Promise<Response> => {
			const url = new URL(request.url)
			if (url.origin !== NATIVE_RELAY_ORIGIN) {
				return empty(404)
			}
			let lease = admitted
			if (lease === undefined && options.onMissingLease !== undefined) {
				const candidates = extractCandidateTokens(request, url)
				if (candidates.length > 0) {
					const persisted = readCurrentNativeActiveLease(storage.kv, now())
					const matched =
						persisted === undefined
							? undefined
							: candidates.find((candidate) => sameSecretToken(persisted.relayToken, candidate))
					if (matched !== undefined) {
						lease = await ensureLease(matched, request.signal)
					}
				}
			}
			const privateAntigravityPath =
				lease?.step.harness === "antigravity" &&
				url.pathname === `/model/${lease.token}/v1/chat/completions`
			const bearer = extractBearerToken(request)
			const bearerAuthorized =
				lease !== undefined && bearer !== undefined && sameSecretToken(lease.token, bearer)
			if (
				lease === undefined ||
				lease.signal.aborted ||
				(!privateAntigravityPath && !bearerAuthorized)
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
						lease.noteInStepToolResultId(call.id)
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
					if (entries.length > 0) {
						lease.noteTranscriptAppended()
					}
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
