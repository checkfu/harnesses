import type { HarnessSession } from "../Harness/Session.ts"
import type { HarnessWorkspace } from "../Workspace/Host.ts"
import type { ProviderCredentials } from "../Providers/Credentials.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import type { Extension } from "@earendil-works/pi-durable"
import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable"
import type { PiHarness } from "agents/harness/pi"
import * as Effect from "effect/Effect"
import * as PubSub from "effect/PubSub"
import * as Stream from "effect/Stream"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import { canonicalSessionOf } from "../Harness/RuntimeConversation.ts"
import { failedHarnessTurn } from "../Harness/HarnessTurn.ts"
import { toolLimitLog } from "../Harness/ToolLimit.ts"
import { makeProviderUsageReceipts } from "../Harness/ProviderUsageReceipts.ts"
import type { ProviderUsageRecorder } from "../Harness/ProviderUsageReceipts.ts"
import type { PreviewPacket } from "../Harness/TurnPreviews.ts"
import type {
	HarnessTurnOutcome,
	HarnessTurnRequest,
	McpServerError,
	McpTurn,
} from "../Harness/TurnContract.ts"
import { builtinToolOf } from "../Protocol/BuiltinTools.ts"
import { decodeAgentTools } from "../Protocol/Connectors.ts"
import type { AgentTool, CustomTool } from "../Protocol/Connectors.ts"
import { Unattended } from "../Protocol/SessionFields.ts"
import type { ProviderCredentialCheck } from "../Providers/Catalog.ts"
import { piWorkspaceExtension } from "../Workspace/PiWorkspace.ts"
import { MCP_TURN_KEY, PiAdmittedExecution } from "./Admission.ts"
import { loadToolSurface, scriptOutputEnv, withScriptBounds } from "./Codemode.ts"
import type { ScriptOutputLocation } from "./Codemode.ts"
import type { ModelUsageRecorder, SettleUsageInput } from "./ModelUsageCalls.ts"
import { PI_HARNESS_SETTINGS, capOutputTokens } from "./PiContextBudget.ts"
import { actionsExtension, customToolsExtension } from "./PiActions.ts"
import {
	abortOperation,
	abortPiDurableTurn,
	closeUnsubmittedPiDurableTurn,
	answerPiDurableCall,
	pausePiDurableTurn,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "./PiDurableEngine.ts"
import type { PiDurableBackend } from "./PiDurableEngine.ts"
import { previewModelRequests } from "./PiEventPreviews.ts"
import { SAVED_CONNECTOR_SEARCH_EXTENSION } from "./PiMcp.ts"
import type { McpResultWorkspace } from "./PiMcp.ts"
import { deferSavedTurnCompaction, recordModelRequests } from "./PiModelUsage.ts"
import { createCheckfuRegistry } from "./PiRefusals.ts"
import { interruptPiRequestsOnOpen } from "./PiRequestRecovery.ts"
import { turnCallLog } from "./PiTurnCalls.ts"
import type { PiProviderRuntimeService } from "./Providers.ts"
import { subagentExtension } from "./Subagent.ts"
import { SqliteTurnFence } from "./TurnFence.ts"
import { withholdSavedConnectorResult } from "./SavedConnectorResults.ts"
import type { SavedConnectorResultProjection } from "./SavedConnectorResults.ts"

type RawDurableObjectState = WorkerObjectState

export interface PiWorkspace extends HarnessWorkspace {
	readonly writeScriptOutput: (
		turn: number,
		path: string,
		content: string | Uint8Array,
		taskId: `script:${string}`,
		signal?: AbortSignal,
	) => Promise<string | undefined>
}

export interface PiConnectorSession {
	readonly publish: (turn: number, mcp: McpTurn) => boolean
	readonly discover: (turn: number, signal?: AbortSignal) => Promise<void>
	readonly undiscovered: () => boolean
	readonly extensions: (workspace?: McpResultWorkspace) => ReadonlyArray<Extension>
	readonly toolOf: Parameters<typeof actionsExtension>[0]
	readonly mcpErrors: (turn: number) => ReadonlyArray<McpServerError>
	readonly legacyDiscovery?: (turn: number) => boolean
	readonly savedCatalogProjection?: (turn: number) => SavedConnectorResultProjection
}

type SessionMcp = PiConnectorSession

export interface PiSessionOptions {
	readonly state: RawDurableObjectState
	readonly providers: PiProviderRuntimeService
	readonly workspace: (sessionId: string) => PiWorkspace
	readonly workspacePrompt?: string
	readonly scriptOutput?: ScriptOutputLocation
	readonly codeMode: (sessionId: string) => CodemodeRemote
	readonly usage: ModelUsageRecorder
	readonly modelCredentials?: ProviderCredentials
	readonly createMcp?: (
		sessionId: string,
		turn: () => number,
		tools: () => ReadonlyArray<AgentTool>,
	) => Promise<PiConnectorSession>
}

class PiLifecycleHost {
	readonly ctx: RawDurableObjectState
	constructor(ctx: RawDurableObjectState) {
		this.ctx = ctx
	}
}

const ADMITTED_EXECUTION = "workspace-execution"
const decodeAdmittedExecution = Schema.decodeUnknownSync(Schema.UndefinedOr(PiAdmittedExecution))
const AGENT_TOOLS = "agent-tools"
const UNATTENDED = "unattended"
const MODEL_RECEIPT = "pi-pending-model-receipt"
const decodeUnattended = Schema.decodeUnknownOption(Unattended)

export const makePiHarnessBackend = (
	harness: PiHarness,
	fence: SqliteTurnFence,
	reset: () => void,
	enterWorkspace: PiDurableBackend["enterWorkspace"],
	checkCredentials: (provider: string) => ProviderCredentialCheck,
): PiDurableBackend => {
	const lock = Semaphore.makeUnsafe(1)
	const withLock: PiDurableBackend["withLock"] = (effect) =>
		lock.withPermit(Effect.uninterruptible(effect))
	const stoppable = new Map<string, Set<AbortController>>()

	return {
		withLock,
		hasApiKey: (provider) => checkCredentials(provider).ok,
		missingCredentialsMessage: (provider) => {
			const check = checkCredentials(provider)
			return check.ok ? `Missing credentials for provider "${provider}".` : check.message
		},
		reset: Effect.andThen(Effect.sync(reset), Effect.never),
		isCancelled: (operationId) => fence.isCancelled(operationId),
		untilCancelled: async (operationId, work) => {
			const controller = new AbortController()
			const running = stoppable.get(operationId) ?? new Set()
			stoppable.set(operationId, running.add(controller))
			if (fence.isCancelled(operationId)) {
				controller.abort()
			}
			try {
				return await work(controller.signal)
			} finally {
				running.delete(controller)
				if (running.size === 0) {
					stoppable.delete(operationId)
				}
			}
		},
		enterWorkspace,
		pi: () => harness.pi(),
		ensureRoot: async (agent) => {
			const pi = await harness.pi()
			const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
			if (conversation === undefined) {
				await harness.root({ agent })
			} else {
				await conversation.configure(agent, BACKGROUND_CONTEXT)
			}
		},
		submit: async (input, operationId) => {
			await harness.submit(input, { operationId, whenBusy: "followUp", onAbort: "keep" })
		},
		wait: async (operationId, signal) => {
			const result = await harness.wait(operationId, signal === undefined ? {} : { signal })
			return result.status === "done"
				? { status: "done" }
				: result.reason === undefined
					? { status: "unanswered" }
					: { status: "unanswered", reason: result.reason }
		},
		signal: (taskId, token, key, value) => harness.signal(taskId, token, key, value),
		abort: (operationId) =>
			Effect.uninterruptible(
				Effect.suspend(() => {
					fence.markCancelled(operationId)
					for (const controller of stoppable.get(operationId) ?? []) {
						controller.abort()
					}
					return withLock(
						Effect.promise(async () => {
							await abortOperation(await harness.pi(), operationId)
							return true
						}),
					)
				}),
			),
	}
}

export const runPiSessionTurn = (
	request: HarnessTurnRequest,
	backend: PiDurableBackend,
): Effect.Effect<HarnessTurnOutcome> =>
	!Number.isSafeInteger(request.turn) || request.turn <= 0
		? Effect.succeed(
				failedHarnessTurn("invalid_turn", "A Session turn must be a positive integer.", true),
			)
		: request.harness === undefined || request.harness === "pi"
			? runPiDurableTurn(backend, request)
			: Effect.succeed(
					failedHarnessTurn("harness_mismatch", "The Pi runtime accepts only Pi turns.", true),
				)

export const makePiSession = (options: PiSessionOptions): Effect.Effect<HarnessSession> =>
	Effect.gen(function* () {
		const rawCtx = options.state
		const sessionId = canonicalSessionOf(rawCtx.id.name)
		if (sessionId === undefined) {
			return yield* Effect.die(new Error("PiSession must be addressed by its session id."))
		}
		const sessionProviders = yield* options.providers.forSession({ sessionId })

		// Load workerd-only modules after Alchemy has evaluated the stack.
		const [
			{ Lifecycle: LifecycleClass },
			{ PiHarness: PiHarnessClass },
			{ RemoteCodemodeSandbox },
			{ ModelReceiptRecovery },
			withToolSurface,
		] = yield* Effect.promise(() =>
			Promise.all([
				import("agents/lifecycle"),
				import("agents/harness/pi"),
				import("@earendil-works/pi-codemode/portable"),
				import("../Harness/ModelReceiptRecovery.ts"),
				loadToolSurface(),
			]),
		)

		const workspace = options.workspace(sessionId)
		const workspaceDeclarations = yield* Effect.promise(() => workspace.declarations())
		const admittedExecution = () =>
			decodeAdmittedExecution(rawCtx.storage.kv.get(ADMITTED_EXECUTION))
		const admittedTurn = (): number => admittedExecution()?.turn ?? 0
		const currentOperationId = (): string | null => admittedExecution()?.operationId ?? null
		const toolLimit = toolLimitLog(rawCtx.storage.kv)
		const currentToolLimitReached = () => {
			const operation = currentOperationId()
			return operation !== null && toolLimit.reached(operation)
		}
		const previews = yield* PubSub.sliding<PreviewPacket>(128)
		const turnCalls = turnCallLog({
			exec: (query, ...bindings) => rawCtx.storage.sql.exec(query, ...bindings),
		})
		let unattended = Option.getOrUndefined(decodeUnattended(rawCtx.storage.kv.get(UNATTENDED)))
		const gatedToolOf = (name: string) =>
			builtinToolOf(admittedExecution()?.builtins, name) ?? mcp?.toolOf(name)
		let declared: ReadonlyArray<AgentTool> | undefined
		const agentTools = (): ReadonlyArray<AgentTool> => {
			if (declared === undefined) {
				const saved = rawCtx.storage.kv.get<string>(AGENT_TOOLS)
				declared = saved === undefined ? [] : decodeAgentTools(saved)
			}
			return declared
		}
		const keepAgentTools = (text: string): boolean => {
			if (rawCtx.storage.kv.get<string>(AGENT_TOOLS) !== undefined) {
				return false
			}
			rawCtx.storage.kv.put(AGENT_TOOLS, text)
			declared = undefined
			return true
		}
		const modelCredentials = options.modelCredentials
		const managedProviderFetch = (provider: string): typeof fetch | undefined => {
			const execution = admittedExecution()
			const listed = execution?.subagents?.agents?.find(
				(agent) => agent.provider === provider && agent.modelCredentialId !== undefined,
			)?.modelCredentialId
			const binding =
				execution?.modelCredential?.provider !== provider && listed !== undefined
					? { id: listed, provider }
					: execution?.modelCredential
			if (execution === undefined || binding === undefined) {
				return undefined
			}
			return modelCredentials?.fetch(
				binding.id,
				provider,
				() => binding.provider === provider && currentOperationId() === execution.operationId,
			)
		}
		let mcp: SessionMcp | undefined
		const loadMcp = async (): Promise<SessionMcp | undefined> => {
			mcp ??= await options.createMcp?.(sessionId, admittedTurn, agentTools)
			return mcp
		}
		if (rawCtx.storage.kv.get<string>(MCP_TURN_KEY) !== undefined) {
			yield* Effect.promise(loadMcp)
		}
		const sandbox = withScriptBounds(
			new RemoteCodemodeSandbox({ remote: () => options.codeMode(sessionId) }),
		)

		const workspaceTools = piWorkspaceExtension(
			workspaceDeclarations,
			options.workspacePrompt,
			(call, signal, taskId) => workspace.call(admittedTurn(), call, taskId, signal),
		)
		const subagentRequests = new Set<string>()
		let catalog: ReturnType<typeof sessionProviders.createModels> | undefined
		let registry = createCheckfuRegistry()
		const installTools = () => {
			for (const extension of withToolSurface(sandbox, [
				workspaceTools,
				...(mcp?.extensions({
					admittedTurn,
					acceptsImages: (provider, modelId) =>
						(catalog ??= sessionProviders.createModels())
							.getModel(provider, modelId)
							?.input.includes("image") === true,
					saveFiles: (files, turn, taskId, signal) =>
						workspace.saveToolResultFiles(turn, files, taskId, signal),
				}) ?? []),
				customToolsExtension(
					agentTools().filter((tool): tool is CustomTool => tool.type === "custom"),
				),
			])) {
				registry.install(extension)
			}
			registry.install(
				subagentExtension({
					config: () => admittedExecution()?.subagents,
					model: (provider, modelId) =>
						(catalog ??= sessionProviders.createModels()).getModel(provider, modelId),
					onChild: (providerSessionId) => {
						subagentRequests.add(providerSessionId)
					},
				}),
			)
			registry.install(
				actionsExtension(
					gatedToolOf,
					{ admit: (taskId) => turnCalls(admittedTurn()).admit(taskId) },
					(name) => agentTools().some((tool) => tool.type === "custom" && tool.name === name),
					() => unattended,
					() => {
						const operation = currentOperationId()
						if (operation !== null) toolLimit.mark(operation)
					},
				),
			)
		}

		const modelUsage = makeProviderUsageReceipts(rawCtx.storage, MODEL_RECEIPT, options.usage)
		const hasUnpricedReceipt = () => {
			const pending = rawCtx.storage.kv.get<SettleUsageInput>(MODEL_RECEIPT)
			return pending?.usage_known === false && pending.cost.type === "unknown"
		}
		const receiptRecovery = new ModelReceiptRecovery("checkfu-pi-receipt-recovery", async () => {
			if (hasUnpricedReceipt()) await modelUsage.recover()
		})
		const scheduleReceiptRecovery = async () => {
			// A lost acknowledgement can replay a budget write for priced usage.
			if (hasUnpricedReceipt() && receiptRecovery.nextAttemptAt() === undefined) {
				await receiptRecovery.schedule()
			}
		}
		const meteredUsage: ProviderUsageRecorder = {
			...modelUsage,
			settle: async (input) => {
				try {
					await modelUsage.settle(input)
				} catch (error) {
					await scheduleReceiptRecovery()
					throw error
				}
			},
		}
		// PiHarness calls this factory again when it reopens after a storage error.
		const harness = new PiHarnessClass({
			harness: async ({ storage, context, onWake }) => {
				const models = previewModelRequests(
					recordModelRequests(
						capOutputTokens(
							sessionProviders.createModels({ currentOperationId, managedProviderFetch }),
						),
						sessionId,
						admittedTurn,
						(model) => sessionProviders.pricingFor(model),
						meteredUsage,
						currentToolLimitReached,
					),
					sessionId,
					admittedExecution,
					(packet) => {
						PubSub.publishUnsafe(previews, packet)
					},
					(providerSessionId) =>
						providerSessionId !== undefined && subagentRequests.has(providerSessionId),
				)
				registry = createCheckfuRegistry()
				installTools()
				const pi = await Harness.open(
					storage,
					{
						models: deferSavedTurnCompaction(
							models,
							() => mcp?.legacyDiscovery?.(admittedTurn()) === true,
						),
						registry,
						onWake,
						settings: PI_HARNESS_SETTINGS,
						env: () => {
							const token = { turn: admittedTurn() }
							return scriptOutputEnv(options.scriptOutput, (path, content, signal) => {
								const taskId = `script:${crypto.randomUUID()}` as const
								return workspace.writeScriptOutput(token.turn, path, content, taskId, signal)
							})
						},
					},
					context,
				)
				try {
					await interruptPiRequestsOnOpen(pi, context)
					return pi
				} catch (error) {
					await pi.close(BACKGROUND_CONTEXT).catch(() => undefined)
					throw error
				}
			},
		})
		const lifecycle = new LifecycleClass(new PiLifecycleHost(rawCtx))
			.use(harness)
			.use(receiptRecovery)
		const fence = new SqliteTurnFence({
			exec: (query, ...bindings) => rawCtx.storage.sql.exec(query, ...bindings),
		})
		const harnessBackend = makePiHarnessBackend(
			harness,
			fence,
			() => {
				rawCtx.abort("A turn did not stop when aborted")
			},
			async (turn, operationId) => {
				const entered = await workspace.enter(turn)
				if (entered) {
					const replaceSavedSearch =
						currentOperationId() !== operationId && mcp?.legacyDiscovery?.(admittedTurn()) === true
					rawCtx.storage.kv.put<PiAdmittedExecution>(ADMITTED_EXECUTION, {
						turn,
						operationId,
						segment: 1,
					})
					if (replaceSavedSearch) {
						const legacy = registry.snapshot().extension(SAVED_CONNECTOR_SEARCH_EXTENSION)
						if (legacy !== undefined) {
							registry.uninstall(legacy)
						}
						installTools()
					}
				}
				return entered
			},
			(provider) => sessionProviders.checkCredentials(provider),
		)
		const backend: PiDurableBackend = {
			...harnessBackend,
			hasModelCredential: modelCredentials?.has ?? (async () => false),
			model: (provider, modelId) =>
				(catalog ??= sessionProviders.createModels()).getModel(provider, modelId),
			enterPreviewSegment: (operationId, segment) => {
				const current = admittedExecution()
				if (current?.operationId === operationId && current.segment < segment) {
					rawCtx.storage.kv.put<PiAdmittedExecution>(ADMITTED_EXECUTION, {
						...current,
						segment,
					})
				}
			},
			turnCalls,
			toolLimitReached: toolLimit.reached,
			savedCatalogProjection: (operationId, turn) =>
				currentOperationId() === operationId && mcp?.legacyDiscovery?.(turn) === true
					? (mcp.savedCatalogProjection?.(turn) ?? withholdSavedConnectorResult)
					: withholdSavedConnectorResult,
			publishMcp: async (request) => {
				const execution = admittedExecution()
				if (
					execution?.operationId === request.operationId &&
					(request.modelCredentialId !== undefined ||
						request.builtins !== undefined ||
						request.subagents !== undefined)
				) {
					rawCtx.storage.kv.put<PiAdmittedExecution>(ADMITTED_EXECUTION, {
						...execution,
						...(request.modelCredentialId === undefined
							? {}
							: {
									modelCredential: { id: request.modelCredentialId, provider: request.provider },
								}),
						...(request.builtins === undefined ? {} : { builtins: request.builtins }),
						...(request.subagents === undefined ? {} : { subagents: request.subagents }),
					})
				}
				if (request.unattended !== undefined && unattended === undefined) {
					rawCtx.storage.kv.put(UNATTENDED, request.unattended)
					unattended = request.unattended
				}
				const session = request.mcp === undefined ? undefined : await loadMcp()
				const published =
					session !== undefined &&
					request.mcp !== undefined &&
					session.publish(request.turn, request.mcp)
				if (request.tools !== undefined && keepAgentTools(request.tools)) {
					installTools()
				}
				return published && session !== undefined && session.undiscovered()
			},
			discoverMcp: async (request, signal) => {
				await mcp?.discover(request.turn, signal)
				installTools()
			},
			mcpToolOf: gatedToolOf,
			mcpErrors: (turn) => mcp?.mcpErrors(turn) ?? [],
		}

		return {
			watchPreviews: (askedSessionId) =>
				askedSessionId === rawCtx.id.name ? Stream.fromPubSub(previews) : Stream.empty,
			alarm: () =>
				Effect.promise(async () => {
					try {
						if (receiptRecovery.nextAttemptAt() === undefined || !hasUnpricedReceipt()) {
							await modelUsage.recover()
						}
					} catch (error) {
						if (!hasUnpricedReceipt()) throw error
						// The turn can stop before its receipt reaches the API Worker.
						await scheduleReceiptRecovery()
					} finally {
						await lifecycle.alarm()
					}
				}),
			recoverTurn: (operationId, segment) => recoverPiDurableTurn(backend, operationId, segment),
			closeUnsubmittedTurn: (operationId) =>
				closeUnsubmittedPiDurableTurn(backend, operationId, (id) => fence.markCancelled(id)),
			runTurn: (request) => runPiSessionTurn(request, backend),
			abortTurn: (operationId) => abortPiDurableTurn(backend, operationId),
			pauseUsage: (operationId, pause, segment) =>
				pausePiDurableTurn(backend, operationId, pause, segment),
			answerCall: (toolUseId, answer) => answerPiDurableCall(backend, toolUseId, answer),
		}
	})
