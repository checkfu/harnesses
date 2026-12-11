import type { ModelPricingSnapshot } from "../Protocol/Pricing.ts"
import type { ProviderTransport } from "./ProviderTransport.ts"
import type { PublishedTurn } from "../Protocol/PublishedTurn.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { DEFAULT_ANTHROPIC_BASE_URL } from "../Providers/Catalog.ts"
import * as Schema from "effect/Schema"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import type { OpenCodeInput } from "agents/harness/opencode"
import { hasImages } from "./ImageInput.ts"
import { harnessCapabilities } from "./Capabilities.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import { truncateText } from "../Protocol/TextBounds.ts"
import type { CapabilityStartContext, LifecycleJobContext } from "agents/lifecycle"
import { ModelReceiptRecovery } from "./ModelReceiptRecovery.ts"
import { openCodeRequestUsage } from "./OpenCodeRequestUsage.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import { applyOpenCodeThinkingOptions } from "./OpenCodeThinking.ts"
import type { StartRuntimePreview } from "./TurnPreviews.ts"
import { watchOpenCodePreviews } from "./OpenCodePreviews.ts"
import { modelToolText } from "./HarnessTools.ts"
import type { WorkspaceToolCall } from "../Workspace/Tools.ts"
import type { HarnessToolHost, HarnessToolOutcome } from "./HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn, nativeOperationId } from "./HarnessTurn.ts"
import type { HarnessTurnDriver } from "./HarnessTurn.ts"
import { TOOL_LIMIT_MESSAGE, toolLimitFailure } from "./ToolLimit.ts"
import {
	openCodeOperationOf,
	openCodeToolContent,
	openCodeToolPauses,
	recoverOpenCodeTools,
} from "./OpenCodeToolPauses.ts"
import { builtinPermission } from "../Protocol/BuiltinTools.ts"
import type { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { NATIVE_BUILTIN_WORKSPACE_TOOLS } from "./Native/CheckfuMcp.ts"
import { createObservedToolLedger } from "./Native/ObservedTools.ts"
import type { ObservedToolLedger } from "./Native/ObservedTools.ts"
import {
	createOpenCodeNativeToolDefinitions,
	OPENCODE_RETAINED_BUILTIN_TOOLS,
	toOpenCodeVirtualSkills,
} from "./OpenCodeNativeTools.ts"
import type { HarnessWorkspaceNative } from "../Workspace/Host.ts"

const NATIVE_OBSERVED_TASK_ID_START = 100_001
const isJsonObject = Schema.is(Schema.JsonObject)

const OPENCODE_NATIVE_TO_BUILTIN: Readonly<Record<string, string>> = {
	read: "read",
	write: "write",
	edit: "edit",
	patch: "edit",
	glob: "find",
	grep: "grep",
	shell: "bash",
}

const isOpenCodeNativeToolAllowed = (
	builtins: BuiltinTools | undefined,
	toolName: string,
): boolean => {
	const mapped = OPENCODE_NATIVE_TO_BUILTIN[toolName]
	return mapped === undefined || builtinPermission(builtins, mapped) === "allow"
}

const PROVIDER = "checkfu"
const PROVIDER_PACKAGE = "@opencode/ai/providers/anthropic"
type OpenCodeToolRegistry = { reload?: () => Promise<void> }
const messageIdOf = (operationId: string) => `msg_${nativeOperationId(operationId)}`
const isMissingMessage = Schema.is(Schema.TaggedStruct("MessageNotFoundError", {}))
const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)
const SessionMessage = Schema.Struct({
	id: Schema.String,
	type: Schema.String,
	status: Schema.optionalKey(Schema.String),
})
const decodeMessages = Schema.decodeUnknownSync(Schema.Array(SessionMessage))
const emptyUsage = () => ({
	input_tokens: 0,
	output_tokens: 0,
	cache_read_input_tokens: 0,
	cache_creation_input_tokens: 0,
})
const decodeUsage = Schema.decodeUnknownOption(
	Schema.Struct({
		type: Schema.Literal("assistant"),
		tokens: Schema.Struct({
			input: Schema.Int,
			output: Schema.Int,
			cache: Schema.optionalKey(Schema.Struct({ read: Schema.Int, write: Schema.Int })),
		}),
	}),
)

export const openOpenCode = async (options: {
	readonly imageInput?: boolean
	readonly ctx: WorkerObjectState
	readonly first: HarnessTurnRequest
	readonly publishedSeed?: ReadonlyArray<PublishedTurn>
	readonly tools: HarnessToolHost
	readonly recoverTool: (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
		scope?: "active" | "history",
	) => Promise<Extract<HarnessToolOutcome, { kind: "result" }> | undefined>
	readonly toolLimitReached: (operationId: string) => boolean
	readonly startPreview?: StartRuntimePreview
	readonly apiKey: string | null
	readonly baseUrl: string | null
	readonly modelMaxTokens?: number
	readonly dispatch?: ProviderTransport & { readonly pricing: ModelPricingSnapshot }
	readonly native?: HarnessWorkspaceNative
	readonly egressFetch?: typeof fetch
	readonly usage: Pick<Parameters<typeof openCodeRequestUsage>[0], "session" | "receipts">
	readonly readRequest: (operationId: string) => HarnessTurnRequest | undefined
}): Promise<HarnessTurnDriver> => {
	const [
		{ Lifecycle },
		{ OpenCodeHarness, ROOT_SESSION },
		{ OpenCodeWorkerd },
		{ Model, Provider, Skill },
	] = await Promise.all([
		import("agents/lifecycle"),
		import("agents/harness/opencode"),
		import("@opencode/sdk/workerd"),
		import("@opencode/plugin"),
	])
	const providerID = Provider.ID.make(PROVIDER)
	const modelID = Model.ID.make(options.first.modelId)
	const outputLimit = Math.min(
		harnessCapabilities.opencode.outputCap.maximumTokens,
		options.modelMaxTokens ?? 8_192,
	)
	const nativeEnabled = options.native !== undefined && options.first.repliesOnly !== true
	const observedByOperation = new Map<string, ObservedToolLedger>()
	const ledgerFor = (operationId: string, turn: number): ObservedToolLedger => {
		const existing = observedByOperation.get(operationId)
		if (existing !== undefined) return existing
		const created = createObservedToolLedger(
			turn,
			undefined,
			undefined,
			NATIVE_OBSERVED_TASK_ID_START,
		)
		observedByOperation.set(operationId, created)
		return created
	}
	const decodeSkillInfo = Schema.decodeUnknownSync(Skill.Info)
	const nativeTools = nativeEnabled ? createOpenCodeNativeToolDefinitions(options.native!) : []
	const nativeToolNames = new Set(nativeTools.map((tool) => tool.name))
	const checkfuToolNames = new Set<string>()
	const pauses = openCodeToolPauses(options.ctx.storage, options.tools)
	let resumeStartup: (() => Promise<void>) | undefined
	const receiptRecovery = new ModelReceiptRecovery(
		"checkfu-opencode-receipt-recovery",
		async () => {
			await options.usage.receipts.recover()
			await resumeStartup?.()
		},
	)
	const lifecycle = new Lifecycle({ ctx: options.ctx }).use(receiptRecovery)
	const baseURL = (options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL) + "/v1"
	const usage = openCodeRequestUsage({
		...options.usage,
		storage: options.ctx.storage,
		endpoint: new URL(baseURL + "/messages"),
		...(options.dispatch === undefined ? {} : { dispatch: options.dispatch }),
		...(options.egressFetch === undefined ? {} : { egressFetch: options.egressFetch }),
		...(nativeEnabled && options.egressFetch === undefined ? { blockDefaultEgress: true } : {}),
		readRequest: options.readRequest,
		ownsRequest: pauses.ownsRequest,
		toolLimitReached: options.toolLimitReached,
		scheduleRecovery: () => receiptRecovery.schedule(),
	})
	const recoverTools = async (request: SessionRequest, boundary: string | undefined) => {
		const operation = openCodeOperationOf(boundary)
		if (
			operation === undefined ||
			boundary === undefined ||
			!pauses.ownsRequest(operation, boundary)
		)
			return undefined
		const signal = new AbortController().signal
		return recoverOpenCodeTools(request, boundary, pauses.messageOwner, async (source, call) => {
			const id = openCodeOperationOf(source)
			const owner = id === undefined ? undefined : options.readRequest(id)
			return owner === undefined
				? undefined
				: options.recoverTool(owner, call, signal, source === boundary ? "active" : "history")
		})
	}
	const foregroundContext = async (request: SessionRequest) => {
		if (request.sessionID !== ROOT_SESSION) {
			return
		}
		const boundary = pauses.requestMessageId(request)
		const operation = openCodeOperationOf(boundary)
		// Protect pending tool markers before deciding whether the model may continue.
		const recovered = await recoverTools(request, boundary)
		const imageErrors = await pauses.protect(request, recovered?.recovered)
		if (operation !== undefined && options.toolLimitReached(operation)) {
			throw new Error(TOOL_LIMIT_MESSAGE)
		}
		usage.mark(request, boundary, imageErrors, recovered?.assistant)
		const admitted = operation === undefined ? undefined : options.readRequest(operation)
		if (admitted !== undefined) {
			applyOpenCodeThinkingOptions(request.options, admitted.modelId, admitted.effort, outputLimit)
		}
		for (const text of [admitted?.system, admitted?.systemContext]) {
			if (
				typeof text === "string" &&
				text !== "" &&
				!request.system.some((part) => part.text === text)
			) {
				request.system.push({ type: "text", text })
			}
		}
		if (options.publishedSeed !== undefined && operation !== undefined) {
			request.messages.unshift(
				...options.publishedSeed.flatMap<SessionRequest["messages"][number]>(
					({ user, assistant }) => [
						{ role: "user", content: [{ type: "text", text: user }] },
						{ role: "assistant", content: [{ type: "text", text: assistant }] },
					],
				),
			)
		}
	}
	let tools: Awaited<ReturnType<HarnessToolHost["list"]>> = []
	let activeBuiltins: BuiltinTools | undefined = options.first.builtins
	let catalogOperation: string | undefined
	const loadTools = async (
		request: HarnessTurnRequest,
		assertCurrent: () => void,
		signal?: AbortSignal,
	) => {
		const declarations = await options.tools.list(request, signal)
		assertCurrent()
		activeBuiltins = request.builtins
		tools = declarations
	}
	let registry: OpenCodeToolRegistry = {}
	class ManagedOpenCodeHarness extends OpenCodeHarness {
		override async onStart(context: CapabilityStartContext): Promise<void> {
			if (pauses.isBlocked()) {
				return
			}
			if (receiptRecovery.nextAttemptAt() !== undefined) {
				// Settle the queued receipt before SDK startup can block on tool discovery.
				resumeStartup = async () => {
					if (!pauses.isBlocked()) {
						await super.onStart(context)
					}
					resumeStartup = undefined
				}
				return
			}
			await super.onStart(context)
		}

		override async onJob(context: LifecycleJobContext) {
			if (context.job.recoveryLoop) {
				if (pauses.isBlocked()) {
					return
				}
				if (resumeStartup !== undefined) {
					// Preserve inbox wakes that SDK startup would not re-enqueue.
					const retryAt = receiptRecovery.nextAttemptAt() ?? Date.now()
					return { rescheduleAt: Math.max(retryAt + 1, Date.now() + 1000) }
				}
			}
			return super.onJob(context)
		}
	}
	const harness = new ManagedOpenCodeHarness({
		defaults: { model: { providerID, id: modelID } },
		opencode: async ({ storage }: { readonly storage: typeof options.ctx.storage }) => {
			const currentRegistry: typeof registry = {}
			registry = currentRegistry
			const operation = pauses.active()
			const initial =
				(operation === undefined ? undefined : options.readRequest(operation)) ?? options.first
			const hydrate = !pauses.isBlocked() && catalogOperation !== initial.operationId
			if (hydrate) {
				await loadTools(initial, () => {
					if (pauses.isBlocked() || pauses.active() !== operation) {
						throw new Error("OpenCode's active operation changed during startup.")
					}
				})
			}
			const opened = await OpenCodeWorkerd.create({
				storage,
				models: { fetch: false, snapshot: false },
				fetch: usage.fetch,
				config: {
					default_agent: "build",
					// Speculative compaction is detached from the turn that triggered it.
					compaction: { background: false },
					agents: {
						build: nativeEnabled
							? {}
							: {
									system: "",
								},
						plan: { disabled: true },
						general: { disabled: true },
						explore: { disabled: true },
						title: { disabled: true },
					},
					providers: {
						lmstudio: { settings: { baseURL: "" } },
						ollama: { settings: { baseURL: "" } },
						vllm: { settings: { baseURL: "" } },
					},
					permissions: nativeEnabled
						? [{ action: "*", resource: "*", effect: "allow" }]
						: [{ action: "execute", resource: "*", effect: "deny" }],
				},
				plugins: [
					{
						id: "checkfu.provider",
						setup: async (context) => {
							await context.provider.transform((editor) => {
								editor.add({
									info: {
										id: providerID,
										name: "Managed provider",
										activation: "enabled",
										package: PROVIDER_PACKAGE,
										settings: {
											baseURL,
											apiKey: options.apiKey ?? "missing",
										},
									},
									models: [
										{
											...Model.Info.default(providerID, modelID),
											...(options.imageInput
												? {
														capabilities: {
															tools: true,
															input: ["text", "image"],
															output: ["text"],
														},
													}
												: {}),
											package: PROVIDER_PACKAGE,
											limit: {
												context: 128_000,
												output: outputLimit,
											},
										},
									],
								})
							})
						},
					},
					{
						id: "checkfu.workspace",
						setup: async (context) => {
							await context.session.hook("context", foregroundContext)
							await context.session.hook("compaction", async (request) => {
								const boundary = pauses.requestMessageId(request)
								const recovered =
									request.sessionID === ROOT_SESSION
										? await recoverTools(request, boundary)
										: undefined
								const imageErrors = await pauses.protect(request, recovered?.recovered)
								if (request.sessionID !== ROOT_SESSION || boundary === undefined) {
									return
								}
								const messages = decodeMessages(
									await context.session.context({ sessionID: ROOT_SESSION }),
								)
								const checkpoint = messages.findLast(
									({ type, status }) => type === "compaction" && status === "running",
								)
								if (checkpoint === undefined) {
									throw new Error("OpenCode could not identify the active compaction checkpoint.")
								}
								// Compaction replaces the user message with its checkpoint. Preserve that
								// checkpoint's exact turn segment for the foreground request and recovery.
								pauses.recordCompactionOwner(checkpoint.id, boundary)
								usage.mark(
									request,
									boundary,
									imageErrors,
									recovered?.assistant === undefined
										? undefined
										: `compaction:${recovered.assistant}`,
								)
							})
							if (nativeEnabled && options.native?.skills !== undefined) {
								const skillsHost = options.native.skills
								const virtualSkills = toOpenCodeVirtualSkills(await skillsHost.list())
								await context.skill.transform((editor) => {
									for (const existing of editor.list()) {
										editor.remove(existing.id)
									}
									for (const skill of virtualSkills) {
										editor.add(decodeSkillInfo(skill))
									}
								})
							}
							if (nativeEnabled) {
								await context.tool.hook("execute.after", async (event) => {
									if (event.sessionID !== ROOT_SESSION) return
									if (checkfuToolNames.has(event.tool)) return
									const activeOp = pauses.active() ?? options.first.operationId
									const ledger = observedByOperation.get(activeOp)
									if (ledger === undefined) return
									const rawId = `${event.messageID}:${event.id}`
									const inputObj: Schema.JsonObject = isJsonObject(event.input)
										? event.input
										: { value: String(event.input ?? "") }
									const admitted = ledger.recordStart({
										rawId,
										name: event.tool,
										input: inputObj,
									})
									if (!admitted.allowed) return
									if (event.status === "error") {
										const errObj = event.error as { readonly message?: unknown }
										const errText =
											typeof errObj.message === "string"
												? errObj.message
												: String(event.error ?? "Native tool failed.")
										ledger.recordResult({
											rawId,
											text: errText,
											isError: true,
										})
										return
									}
									const content = event.result.content
									const resultText =
										typeof content === "string"
											? content
											: Array.isArray(content)
												? content
														.map((part) => {
															if (
																typeof part === "object" &&
																part !== null &&
																"text" in part &&
																typeof part.text === "string"
															) {
																return part.text
															}
															return ""
														})
														.filter((chunk) => chunk !== "")
														.join("\n")
												: ""
									ledger.recordResult({
										rawId,
										text: resultText,
										isError: false,
									})
								})
							}
							currentRegistry.reload = () => context.tool.reload()
							await context.tool.transform((editor) => {
								checkfuToolNames.clear()
								for (const existing of editor.list()) {
									const retain =
										nativeEnabled &&
										OPENCODE_RETAINED_BUILTIN_TOOLS.has(existing.id) &&
										(existing.id !== "skill" || options.native?.skills !== undefined)
									if (!retain) {
										editor.remove(existing.id)
									}
								}
								const activeNativeNames = new Set<string>()
								if (nativeEnabled) {
									for (const nativeTool of nativeTools) {
										if (isOpenCodeNativeToolAllowed(activeBuiltins, nativeTool.name)) {
											activeNativeNames.add(nativeTool.name)
											editor.add(nativeTool)
										}
									}
								}
								for (const tool of tools) {
									if (
										nativeEnabled &&
										builtinPermission(activeBuiltins, tool.name) !== "ask" &&
										(NATIVE_BUILTIN_WORKSPACE_TOOLS.has(tool.name) ||
											activeNativeNames.has(tool.name) ||
											nativeToolNames.has(tool.name))
									) {
										continue
									}
									checkfuToolNames.add(tool.name)
									editor.add({
										name: tool.name,
										description: tool.description,
										input: decodeJsonObject(tool.parameters),
										options: { codemode: false },
										execute: async (input, native) => {
											if (native.sessionID !== ROOT_SESSION) {
												throw new Error("Workspace tools require the root session.")
											}
											const messages = decodeMessages(
												await context.session.context({ sessionID: native.sessionID }),
											)
											const index = messages.findIndex(({ id }) => id === native.messageID)
											const origin =
												index < 1
													? undefined
													: messages
															.slice(0, index)
															.findLast(
																({ type, status, id }) =>
																	(type === "user" ||
																		(type === "compaction" && status === "completed")) &&
																	pauses.messageOwner(id) !== undefined,
															)
											const boundary = pauses.messageOwner(origin?.id)
											const operation = openCodeOperationOf(boundary)
											const request =
												operation !== undefined &&
												boundary !== undefined &&
												pauses.ownsRequest(operation, boundary)
													? options.readRequest(operation)
													: undefined
											if (request === undefined) {
												throw new Error(
													"The runtime could not identify the turn issuing this tool call.",
												)
											}
											const call = {
												id: `${native.messageID}:${native.id}`,
												name: tool.name,
												arguments: decodeJsonObject(input),
											}
											const outcome = await options.tools.call(request, call, native.signal)
											if (outcome.kind === "paused") {
												const content = pauses.record(
													request.operationId,
													native.id,
													call,
													outcome.action,
												)
												return { content, metadata: {} }
											}
											const { result } = outcome
											if (result.isError) {
												throw new Error(
													modelToolText(result, outcome.truncated) || "Workspace tool failed.",
												)
											}
											return {
												content: openCodeToolContent(result, outcome.truncated),
												metadata: {},
											}
										},
									})
								}
							})
						},
					},
				],
			})
			if (hydrate) {
				catalogOperation = initial.operationId
			}
			return opened
		},
	})
	lifecycle.use(harness)
	let previewController: AbortController | undefined
	const closePreviews = () => {
		previewController?.abort()
		previewController = undefined
	}
	// The active context can omit the segment's input and usage after compaction.
	const receiptOf = (messageID: string, signal: AbortSignal) =>
		harness.use(async ({ message }) => {
			let usage = emptyUsage()
			let startedAt: number | undefined
			let usageObserved = false
			let thinking = ""
			let userBoundary = false
			let cursor: string | undefined
			for (;;) {
				signal.throwIfAborted()
				const page = await message.list(
					cursor === undefined
						? { sessionID: ROOT_SESSION, order: "desc", limit: 50 }
						: { sessionID: ROOT_SESSION, cursor },
					{ signal },
				)
				for (const entry of page.data) {
					if (entry.id === messageID) {
						return { usage, startedAt, usageObserved, thinking: thinking || null }
					}
					if (entry.type === "user") {
						usage = emptyUsage()
						usageObserved = false
						thinking = ""
						userBoundary = true
					}
					if (entry.type === "idle") {
						startedAt = undefined
						userBoundary = false
					}
					// Mirror OpenCode's first idle or subsequent user boundary when scanning backwards.
					if (entry.type === "assistant" && (userBoundary || startedAt === undefined)) {
						startedAt = entry.time.created
						userBoundary = false
					}
					if (entry.type === "assistant") {
						for (const part of entry.content.toReversed()) {
							if (part.type === "reasoning" && part.text !== "") {
								thinking = truncateText(
									thinking === "" ? part.text : `${part.text}\n\n${thinking}`,
									MAX_THINKING_TEXT_LENGTH,
								)
							}
						}
					}
					const decoded = decodeUsage(entry)
					if (decoded._tag === "Some") {
						usageObserved = true
						usage.input_tokens += decoded.value.tokens.input
						usage.output_tokens += decoded.value.tokens.output
						usage.cache_read_input_tokens += decoded.value.tokens.cache?.read ?? 0
						usage.cache_creation_input_tokens += decoded.value.tokens.cache?.write ?? 0
					}
				}
				const next = page.cursor.next
				if (next === undefined || next === null) {
					throw new Error("OpenCode could not find the native segment in its saved history.")
				}
				cursor = next
			}
		})
	const discardUnpublished = (ids: ReadonlyArray<string>, signal: AbortSignal) =>
		harness.use(async ({ sessions }) => {
			for (const id of ids) {
				signal.throwIfAborted()
				const messageID = messageIdOf(id)
				try {
					await sessions.message.get({ sessionID: ROOT_SESSION, messageID }, { signal })
				} catch (error) {
					if (isMissingMessage(error)) {
						continue
					}
					throw error
				}
				signal.throwIfAborted()
				// The unpublished IDs form a suffix. Rewind OpenCode's transcript and compaction,
				// leaving files under the separate Checkfu workspace's ownership.
				await sessions.revert.stage({ sessionID: ROOT_SESSION, messageID, files: false })
				await sessions.revert.commit({ sessionID: ROOT_SESSION })
				return
			}
		})
	const assertActive = (request: HarnessTurnRequest, signal: AbortSignal) => {
		signal.throwIfAborted()
		if (pauses.active() !== request.operationId) {
			throw new Error("OpenCode's active operation changed before submission.")
		}
	}
	const refreshTools = async (request: HarnessTurnRequest, signal: AbortSignal) => {
		if (catalogOperation === request.operationId) {
			return
		}
		await harness.use(async () => {
			assertActive(request, signal)
			if (catalogOperation === request.operationId) {
				return
			}
			await loadTools(request, () => assertActive(request, signal), signal)
			// A cold host can open for abort before it initializes the plugin. Its first
			// tool transform will read the declarations loaded here.
			await registry.reload?.()
			assertActive(request, signal)
			catalogOperation = request.operationId
		})
	}
	return {
		submit: async (request, signal) => {
			signal.throwIfAborted()
			if (options.apiKey === null) {
				return
			}
			const operation = await pauses.prepare(request, signal, (id) =>
				harness.abort({ operationId: id }),
			)
			if (operation === undefined) {
				return
			}
			if (nativeEnabled) {
				ledgerFor(request.operationId, request.turn)
			}
			await refreshTools(request, signal)
			if (operation.first && request.unpublishedOperationIds.length > 0) {
				await discardUnpublished(request.unpublishedOperationIds, signal)
			}
			assertActive(request, signal)
			if (options.startPreview !== undefined) {
				closePreviews()
				const controller = new AbortController()
				previewController = controller
				const attached = watchOpenCodePreviews(
					harness,
					ROOT_SESSION,
					`msg_${operation.operation}`,
					(timestamp) => options.startPreview?.(request.operationId, timestamp),
					AbortSignal.any([signal, controller.signal]),
				)
				// Let the local event listener attach before a fast first token, with a
				// bounded wait so observations cannot hold up model execution.
				await Promise.race([
					attached,
					new Promise<void>((resolve) => {
						setTimeout(resolve, 50)
					}),
				])
			}
			try {
				assertActive(request, signal)
				const input: OpenCodeInput =
					operation.first && hasImages(request.images)
						? {
								text: operation.text,
								files: request.images.map(({ media_type, data }) => ({
									uri: `data:${media_type};base64,${data}`,
									source: { type: "inline" },
								})),
							}
						: operation.text
				await harness.submit(input, { operationId: operation.operation })
			} catch (error) {
				closePreviews()
				throw error
			}
		},
		settle: async (request, signal) => {
			try {
				if (options.apiKey === null) {
					return failedHarnessTurn(
						"missing_credentials",
						"Set ANTHROPIC_API_KEY to run OpenCode with Anthropic.",
						true,
					)
				}
				const existing = pauses.paused(request.operationId)
				if (existing !== undefined) {
					return existing
				}
				const id = pauses.nativeId(request.operationId)
				const wait = new AbortController()
				const outcome = await Promise.race([
					harness
						.wait(id, { signal: AbortSignal.any([signal, wait.signal]) })
						.then((result) => ({ kind: "settled" as const, result })),
					pauses
						.watch(request.operationId)
						.then((markers) => ({ kind: "paused" as const, markers })),
				]).finally(() => {
					wait.abort()
					pauses.unwatch(request.operationId)
				})
				const flushObserved = (
					opts: { readonly crashed?: boolean; readonly keep?: boolean } = {},
				) => {
					if (!nativeEnabled) return {}
					const events = observedByOperation
						.get(request.operationId)
						?.flush({ crashed: opts.crashed === true })
					if (opts.keep !== true) {
						observedByOperation.delete(request.operationId)
					}
					return events === undefined || events.length === 0 ? {} : { tool_events: [...events] }
				}
				const message = `msg_${id}`
				const ending = usage.endingOf(message)
				if (ending?.type === "interrupted_recovery") {
					return { ...interruptedTurn, ...flushObserved({ crashed: true }) }
				}
				if (outcome.kind === "settled" && options.toolLimitReached(request.operationId)) {
					const receipt = await receiptOf(message, signal)
					signal.throwIfAborted()
					return { ...toolLimitFailure(receipt.usage), ...flushObserved() }
				}
				if (outcome.kind === "settled" && ending?.type === "refusal") {
					const { usage: modelUsage, thinking } = await receiptOf(message, signal)
					signal.throwIfAborted()
					return {
						ok: true,
						reply: {
							thinking,
							text: ending.text,
							...modelUsage,
							stop_reason: { type: "refusal" },
						},
						...flushObserved(),
					}
				}
				if (outcome.kind === "settled" && outcome.result.status === "unanswered") {
					if (outcome.result.reason === "interrupted") {
						return { ...interruptedTurn, ...flushObserved({ crashed: true }) }
					}
					const receipt = await receiptOf(message, signal).catch(() => undefined)
					signal.throwIfAborted()
					return {
						...failedHarnessTurn(
							"opencode_turn_failed",
							"OpenCode could not complete the turn.",
							false,
							receipt?.usageObserved === true ? receipt.usage : undefined,
						),
						...flushObserved(),
					}
				}
				const { usage: modelUsage, startedAt, thinking } = await receiptOf(message, signal)
				if (outcome.kind === "paused") {
					const parked = pauses.park(request.operationId, outcome.markers, modelUsage)
					await harness.abort({ operationId: id })
					return { ...parked, ...flushObserved({ keep: true }) }
				}
				const text = outcome.result.text ?? ""
				const bounded = truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
				return {
					ok: true,
					reply: {
						...(startedAt === undefined ? {} : { response_started_at: startedAt }),
						thinking,
						text: bounded,
						...(ending?.type === "output_limit" || bounded !== text
							? { truncated: true as const }
							: {}),
						...modelUsage,
						stop_reason: { type: "end_turn" },
					},
					...flushObserved(),
				}
			} finally {
				closePreviews()
			}
		},
		abort: (id) => harness.abort({ operationId: pauses.cancel(id) }),
		alarm: async () => {
			if (receiptRecovery.nextAttemptAt() === undefined) {
				try {
					await usage.recover()
				} catch (error) {
					if (receiptRecovery.nextAttemptAt() === undefined) {
						throw error
					}
				}
			}
			await lifecycle.alarm()
		},
	}
}
