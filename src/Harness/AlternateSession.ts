import type { RelayHarnessSession } from "./Session.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import type { WorkspaceRuntimeLoader } from "@cloudflare/computer"
import type { DeepSeekImagesBinding } from "@checkfu/deepseek-durable-objects/engine"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import * as Stream from "effect/Stream"
import { DEFAULT_OPENROUTER_BASE_URL } from "../Providers/Catalog.ts"
import type { ProviderRuntimeConfig } from "../Providers/Catalog.ts"
import type { ProviderCredentials } from "../Providers/Credentials.ts"
import {
	createProviderModels,
	modelPriceEvidence,
	resolveProviderDispatch,
} from "../Providers/Runtime.ts"
import type { AgentTool } from "../Protocol/Connectors.ts"
import { isAgentHarness } from "../Protocol/HarnessIds.ts"
import { MAX_MODEL_OUTPUT_TOKENS } from "../Protocol/Limits.ts"
import type { NativeStepDispatch, NativeStepResult } from "../Protocol/Native.ts"
import { customEndpointDigest } from "../Protocol/CustomEndpoint.ts"
import type { PublishedTurn } from "../Protocol/PublishedTurn.ts"
import type { HarnessWorkspace } from "../Workspace/Host.ts"
import type { ModelUsageRecorder } from "../Pi/ModelUsageCalls.ts"
import { snapshotRequestPricing } from "../Pi/PiRequestPricing.ts"
import { turnCallLog } from "../Pi/PiTurnCalls.ts"
import { SqliteTurnFence } from "../Pi/TurnFence.ts"
import {
	CUSTOM_MANAGED_MODEL_PREFIX,
	deepSeekDirectAcceptsImages,
	harnessModelProvider,
	harnessWireFormats,
	resolveCustomManagedModel,
} from "./AgentHarnessAdmission.ts"
import { makeAlternateTurns } from "./AlternateTurns.ts"
import type { ToolResultImageSupport } from "./AlternateTurns.ts"
import { connectorCallTool, decodeConnectorCall } from "./ConnectorCall.ts"
import { harnessCapabilities } from "./Capabilities.ts"
import { withRepliesOnly } from "./HarnessTools.ts"
import { MAX_HARNESS_TOOL_IMAGE_CHARS } from "../Protocol/ImageInput.ts"
import { failedHarnessTurn, failedDriver } from "./HarnessTurn.ts"
import type { HarnessTurnDriver } from "./HarnessTurn.ts"
import { makeHarnessUsageReceipts } from "./HarnessUsageReceipts.ts"
import type { withHarnessCodeMode } from "./HarnessCodeMode.ts"
import { makeManagedToolHost } from "./ManagedToolHost.ts"
import type { ManagedConnectorSession } from "./ManagedToolHost.ts"
import { makeNativeRelay, readCurrentNativeActiveLease } from "./Native/NativeRelay.ts"
import { cancelOpenCodeOperation } from "./OpenCodeToolPauses.ts"
import { canonicalSessionOf } from "./RuntimeConversation.ts"
import { withSubagentRosterContext } from "./SubagentPrompt.ts"
import {
	clearSubagentOperationState,
	makeSubagentUsageTracker,
	withHarnessSubagents,
} from "./SubagentRunner.ts"
import type { HarnessSubagentHost } from "./SubagentRunner.ts"
import type { WorkspaceToolCall } from "../Workspace/Tools.ts"
import { makeHarnessToolActions } from "./ToolActions.ts"
import { readCustomStepProtocol } from "./SteppedHarness.ts"
import { toolLimitLog } from "./ToolLimit.ts"
import { harnessAcceptsImages } from "./TurnContract.ts"
import type { HarnessActionAnswer, HarnessTurnRequest } from "./TurnContract.ts"
import { makeTurnPreviews } from "./TurnPreviews.ts"
import type { PreviewPacket } from "./TurnPreviews.ts"

const MANAGED_API_KEY = "checkfu-managed"

const withRosterDriver = (driver: HarnessTurnDriver): HarnessTurnDriver => ({
	...(driver.usageIsSegmentTotal === undefined
		? {}
		: { usageIsSegmentTotal: driver.usageIsSegmentTotal }),
	submit: (request, signal) => driver.submit(withSubagentRosterContext(request), signal),
	settle: (request, signal, segment) =>
		driver.settle(withSubagentRosterContext(request), signal, segment),
	abort: driver.abort,
	alarm: driver.alarm,
})

const emptyConnectors: ManagedConnectorSession = {
	publish: () => true,
	discover: async () => {},
	managedTools: () => [],
	mcpErrors: () => [],
}

export interface HarnessProviderEndpoint {
	readonly key: string | null
	readonly baseUrl?: string | null
}

export interface AlternateSessionOptions {
	readonly state: WorkerObjectState
	readonly workspace: (session: string) => HarnessWorkspace
	readonly providerConfig: ProviderRuntimeConfig
	readonly usage: ModelUsageRecorder
	readonly modelCredentials?: ProviderCredentials
	readonly codeModeLoader?: () => WorkspaceRuntimeLoader
	readonly deepSeek?: HarnessProviderEndpoint
	/** A Cloudflare Images binding for inline DeepSeek input and tool images. */
	readonly deepSeekImages?: {
		readonly binding: DeepSeekImagesBinding
		readonly maxInputImages?: number
	}
	readonly openRouter?: HarnessProviderEndpoint
	readonly custom?: {
		readonly endpoint: string
		readonly token: string
		readonly protocol?: 2
		/** Keep stable only while the same endpoint authority may receive prior tool results. */
		readonly historyScope?: string
		readonly fetch?: typeof fetch
	}
	readonly nativeStep?: (step: NativeStepDispatch, signal: AbortSignal) => Promise<NativeStepResult>
	readonly reattachNativeStep?: (
		stepId: string,
		step: NativeStepDispatch,
		signal: AbortSignal,
	) => Promise<NativeStepResult | "missing">
	readonly abortNativeStep?: (stepId?: string) => Promise<void>
	readonly nativeWorkspaceDir?: string
	readonly g2Native?: {
		readonly enabled?: boolean
		readonly workspaceDir?: string
		readonly allowWebSearch?: boolean
	}
	readonly createMcp?: (
		session: string,
		turn: () => number,
		tools: () => ReadonlyArray<AgentTool>,
	) => ManagedConnectorSession | Promise<ManagedConnectorSession>
}

export interface AlternateHarnessSession extends RelayHarnessSession {
	/** Read the image limits for this exact pending owner-supplied result, without answering it. */
	readonly pendingToolResultImages: (
		toolUseId: string,
	) => Effect.Effect<ToolResultImageSupport | null>
}

export const makeAlternateSession = (
	options: AlternateSessionOptions,
): Effect.Effect<AlternateHarnessSession> =>
	Effect.gen(function* () {
		const raw = options.state
		const { storage } = raw
		const custom = options.custom ?? null
		const customDigest =
			custom?.protocol === 2
				? yield* Effect.promise(() => customEndpointDigest(custom.endpoint))
				: undefined
		const models = createProviderModels(options.providerConfig)
		const isExternalCustomV2 = (request: HarnessTurnRequest) =>
			request.harness === "custom" &&
			custom?.protocol === 2 &&
			!request.modelId.startsWith(CUSTOM_MANAGED_MODEL_PREFIX)
		const hasVisionModel = ({ provider, modelId }: HarnessTurnRequest) =>
			models.getModel(provider, modelId)?.input.includes("image") === true
		const deepSeekImages = (request: HarnessTurnRequest) =>
			(
				request.provider === "deepseek"
					? deepSeekDirectAcceptsImages(request.modelId)
					: hasVisionModel(request)
			)
				? options.deepSeekImages
				: undefined
		const maxDeepSeekImages = options.deepSeekImages?.maxInputImages ?? 8
		const smallToolImageBudget: ToolResultImageSupport = {
			maxImageChars: MAX_HARNESS_TOOL_IMAGE_CHARS,
		}
		const toolResultImageSupport = (
			request: HarnessTurnRequest,
		): ToolResultImageSupport | undefined => {
			if (request.harness === "deepseek") {
				return deepSeekImages(request) === undefined ? undefined : { maxImages: maxDeepSeekImages }
			}
			if (
				isAgentHarness(request.harness) &&
				harnessCapabilities[request.harness].images.toolResult
			) {
				return hasVisionModel(request) ? smallToolImageBudget : undefined
			}
			if (!isExternalCustomV2(request) || customDigest === undefined) {
				return undefined
			}
			const protocol = readCustomStepProtocol(storage.kv, request.operationId)
			return protocol?.endpointDigest === customDigest && protocol.images === true
				? smallToolImageBudget
				: undefined
		}
		const hasInlineToolImages = (request: HarnessTurnRequest) =>
			toolResultImageSupport(request) !== undefined ||
			(isAgentHarness(request.harness) &&
				request.harness !== "pi" &&
				request.harness !== "deepseek" &&
				harnessCapabilities[request.harness].images.mcp === "inline-for-vision-model" &&
				hasVisionModel(request))
		const supportsImageInput = (request: HarnessTurnRequest) =>
			isExternalCustomV2(request) ||
			(request.harness !== undefined &&
				request.harness !== "pi" &&
				harnessAcceptsImages(request.harness, "user_message") &&
				(request.harness === "deepseek"
					? deepSeekImages(request) !== undefined
					: hasVisionModel(request)))
		const session = canonicalSessionOf(raw.id.name)
		if (session === undefined) {
			return yield* Effect.die(new Error("A session id is required."))
		}
		const { modelCredentials, providerConfig } = options
		const workspace = options.workspace(session)
		const previewPackets = yield* PubSub.sliding<PreviewPacket>(128)
		const previews = makeTurnPreviews(session, (packet) =>
			PubSub.publishUnsafe(previewPackets, packet),
		)
		const modelUsage = options.usage
		const sql = {
			exec: (query: string, ...args: ReadonlyArray<unknown>) => storage.sql.exec(query, ...args),
		}
		const fence = new SqliteTurnFence(sql)
		const relay = makeNativeRelay({
			session,
			storage,
			record: modelUsage,
			...(options.reattachNativeStep === undefined
				? {}
				: {
						onMissingLease: async () => {
							const persisted = readCurrentNativeActiveLease(storage.kv)
							if (persisted === undefined) {
								return
							}
							if (fence.isCancelled(persisted.operationId)) {
								relay.deleteLease(persisted.operationId, persisted.stepId)
								if (options.abortNativeStep !== undefined) {
									raw.waitUntil(options.abortNativeStep(persisted.stepId).catch(() => undefined))
								}
								return
							}
							raw.waitUntil(
								alternate.recover(persisted.operationId, persisted.segment).catch(() => undefined),
							)
						},
					}),
		})
		const receipts = makeHarnessUsageReceipts(storage, modelUsage)
		const subagentUsage = makeSubagentUsageTracker(storage)
		const toolLimit = toolLimitLog(storage.kv)
		const actions = makeHarnessToolActions(
			storage,
			(id) => fence.isCancelled(id),
			turnCallLog(sql),
			hasInlineToolImages,
			(request) => toolLimit.mark(request.operationId),
		)
		let managedHost: ReturnType<typeof makeManagedToolHost> | undefined
		let codeModeHost: ReturnType<typeof withHarnessCodeMode> | undefined
		let subagentHost: HarnessSubagentHost | undefined
		const recoverTool = async (
			request: HarnessTurnRequest,
			call: WorkspaceToolCall,
			signal: AbortSignal,
			scope?: "active" | "history",
		) => {
			if (codeModeHost === undefined || call.name !== connectorCallTool.name) {
				return actions.recoverInterrupted(request, call, signal, scope)
			}
			const input = decodeConnectorCall(call.arguments)
			return Option.isNone(input)
				? undefined
				: actions.recoverInterrupted(request, { id: call.id, ...input.value }, signal, scope)
		}
		const alternate = makeAlternateTurns(
			storage,
			fence,
			(turn) => workspace.enter(turn),
			async (rawFirst) => {
				const first = withSubagentRosterContext(rawFirst)
				const workspaceTools = await workspace.declarations()
				const managedTools = makeManagedToolHost({
					workspace: workspaceTools,
					executeWorkspace: (turn, call, taskId, signal) =>
						workspace.call(turn, call, taskId, signal),
					actions,
					inlineImages: hasInlineToolImages,
					saveFiles: (request, files, taskId, signal) =>
						workspace.saveToolResultFiles(request.turn, files, taskId, signal),
					createMcp: (turn, tools) => options.createMcp?.(session, turn, tools) ?? emptyConnectors,
				})
				managedHost = managedTools
				codeModeHost =
					options.codeModeLoader === undefined
						? undefined
						: (await import("./HarnessCodeMode.ts")).withHarnessCodeMode({
								host: managedTools,
								actions,
								readRequest: (id) => alternate.request(id),
								storage,
								loader: options.codeModeLoader,
							})
				subagentHost = withHarnessSubagents({
					host: codeModeHost ?? managedTools,
					childHost: managedTools,
					actions,
					storage,
					session,
					providerConfig,
					...(modelCredentials === undefined ? {} : { modelCredentials }),
					receipts: receipts.subagent,
					usageTracker: subagentUsage,
					toolLimitReached: toolLimit.reached,
					readRequest: (id) => alternate.request(id),
					turnSignal: (id) => alternate.turnSignal(id),
				})
				const tools = withRepliesOnly(subagentHost)
				const seedKey = "harness-published-seed"
				const publishedSeed =
					storage.kv.get<ReadonlyArray<PublishedTurn>>(seedKey) ?? first.published
				if (publishedSeed !== undefined) {
					storage.kv.put(seedKey, publishedSeed)
				}
				const host = {
					ctx: raw,
					first,
					tools,
					startPreview: previews.response,
					...(publishedSeed === undefined ? {} : { publishedSeed }),
				}
				const provider = harnessModelProvider(
					first.harness,
					first.provider,
					first.modelId,
					providerConfig.customProviders,
				)
				const modelFetch =
					provider === undefined
						? undefined
						: first.modelCredentialId === undefined
							? providerConfig.managedProviderFetch?.(provider)
							: modelCredentials?.fetch(first.modelCredentialId, provider, () => true)
				const managed = modelFetch !== undefined
				const managedTransport = modelFetch === undefined ? {} : { modelFetch }
				const harnessProviderConfig =
					modelFetch === undefined || provider === undefined
						? providerConfig
						: {
								...providerConfig,
								baseUrlOverrides: { ...providerConfig.baseUrlOverrides, [provider]: null },
								managedProviderFetch: (asked: string) =>
									asked === provider ? modelFetch : undefined,
							}
				switch (first.harness) {
					case "antigravity":
					case "grok-build":
					case "codex":
					case "claude-code": {
						const send = options.nativeStep
						if (send === undefined) {
							return failedDriver(
								"native_container_unavailable",
								"Configure a container for this harness.",
							)
						}
						const format = harnessWireFormats[first.harness]
						const resolved = await resolveProviderDispatch(
							harnessProviderConfig,
							{
								provider: first.provider,
								modelId: first.modelId,
								wireFormat: format,
							},
							AbortSignal.timeout(10_000),
						)
						if (resolved === undefined) {
							return {
								submit: async () => {},
								settle: async () =>
									failedHarnessTurn(
										"native_provider_unavailable",
										"Configure credentials for this harness model’s provider.",
										true,
									),
								abort: async () => true,
								alarm: async () => {},
							}
						}
						const { pricing, ...binding } = resolved
						const { openNativeHarness } = await import("./Native/NativeHarness.ts")
						return withRosterDriver(
							openNativeHarness({
								...host,
								harness: first.harness,
								binding: {
									...binding,
									format: format === "openai-completions" ? "chat-completions" : format,
								},
								pricing: snapshotRequestPricing(pricing.model, pricing.evidence),
								outputTokenLimit: Math.min(MAX_MODEL_OUTPUT_TOKENS, pricing.model.maxTokens),
								...(hasInlineToolImages(first) ? { stepToolImages: actions.stepToolImages } : {}),
								relay,
								send,
								...(options.reattachNativeStep === undefined
									? {}
									: { reattach: options.reattachNativeStep }),
								...(options.abortNativeStep === undefined
									? {}
									: { abortStep: options.abortNativeStep }),
								...(options.nativeWorkspaceDir === undefined
									? {}
									: { nativeWorkspaceDir: options.nativeWorkspaceDir }),
								...(options.g2Native === undefined ? {} : { g2Native: options.g2Native }),
								toolLimitReached: toolLimit.reached,
								history: (request) => alternate.history(request),
								restoreWorkspace: actions.restoreWorkspace,
							}),
						)
					}
					case "deepseek": {
						const { openDeepSeek } = await import("./DeepSeek/DeepSeek.ts")
						const model = models.getModel(first.provider, first.modelId)
						const images = deepSeekImages(first)
						const openRouter = first.provider === "openrouter"
						const direct = first.provider === "deepseek"
						const transport =
							openRouter || direct
								? undefined
								: await resolveProviderDispatch(
										harnessProviderConfig,
										{
											provider: first.provider,
											modelId: first.modelId,
											wireFormat: "anthropic-messages",
										},
										AbortSignal.timeout(10_000),
									)
						const configured = transport?.model === first.modelId ? transport : undefined
						const pricing =
							configured !== undefined
								? snapshotRequestPricing(configured.pricing.model, configured.pricing.evidence)
								: model !== undefined
									? snapshotRequestPricing(model, modelPriceEvidence(harnessProviderConfig, model))
									: undefined
						const credential = openRouter
							? options.openRouter?.key
							: direct
								? options.deepSeek?.key
								: undefined
						return withRosterDriver(
							await openDeepSeek({
								...host,
								...(model === undefined ? {} : { modelMaxTokens: model.maxTokens }),
								...(pricing === undefined ? {} : { pricing }),
								...(workspace.native === undefined ? {} : { native: workspace.native }),
								recoverTool,
								...(images === undefined
									? {}
									: {
											imagesBinding: images.binding,
											maxInputImages: maxDeepSeekImages,
										}),
								toolLimitReached: toolLimit.reached,
								...managedTransport,
								...(configured === undefined ? {} : { transport: configured }),
								apiKey:
									managed || configured !== undefined ? MANAGED_API_KEY : (credential ?? null),
								baseUrl: openRouter
									? ((managed ? null : options.openRouter?.baseUrl) ?? DEFAULT_OPENROUTER_BASE_URL)
									: managed
										? null
										: (options.deepSeek?.baseUrl ?? null),
								usage: { session, receipts: receipts.deepSeek },
							}),
						)
					}
					case "opencode": {
						const { openOpenCode } = await import("./OpenCode.ts")
						const model = models.getModel(first.provider, first.modelId)
						const resolved = await resolveProviderDispatch(
							harnessProviderConfig,
							{
								provider: first.provider,
								modelId: first.modelId,
								wireFormat: harnessWireFormats.opencode,
							},
							AbortSignal.timeout(10_000),
						)
						const dispatch =
							resolved === undefined
								? undefined
								: {
										...resolved,
										pricing: snapshotRequestPricing(
											resolved.pricing.model,
											resolved.pricing.evidence,
										),
									}
						return withRosterDriver(
							await openOpenCode({
								...host,
								...(model === undefined
									? {}
									: { modelMaxTokens: model.maxTokens, modelContextWindow: model.contextWindow }),
								...(workspace.native === undefined ? {} : { native: workspace.native }),
								recoverTool,
								toolLimitReached: toolLimit.reached,
								imageInput: supportsImageInput(first),
								apiKey: dispatch === undefined ? null : MANAGED_API_KEY,
								baseUrl: null,
								...(dispatch === undefined ? {} : { dispatch }),
								usage: { session, receipts: receipts.openCode },
								readRequest: (id) => {
									const saved = alternate.request(id)
									return saved === undefined ? undefined : withSubagentRosterContext(saved)
								},
							}),
						)
					}
					case "custom": {
						if (custom === null) {
							return {
								submit: async () => {},
								settle: async () =>
									failedHarnessTurn(
										"custom_harness_unavailable",
										"The custom harness is not configured for this deployment.",
										true,
									),
								abort: async () => true,
								alarm: async () => {},
							}
						}
						const { openCustomHarness } = await import("./CustomHarness.ts")
						const selection = resolveCustomManagedModel(
							first.modelId,
							providerConfig.customProviders,
						)
						if (selection !== null) {
							const { withCustomModelTool } = await import("./CustomModelTool.ts")
							host.tools = withCustomModelTool({
								tools,
								actions,
								config: harnessProviderConfig,
								selection,
								session,
								receipts: receipts.custom,
								usesV2: (operationId) => {
									const saved = readCustomStepProtocol(storage.kv, operationId)
									return saved !== undefined && saved.endpointDigest === customDigest
								},
							})
						}
						return withRosterDriver(
							openCustomHarness({
								...host,
								toolLimitReached: toolLimit.reached,
								endpoint: custom.endpoint,
								token: custom.token,
								...(custom.protocol === undefined ? {} : { protocol: custom.protocol }),
								...(custom.historyScope === undefined ? {} : { historyScope: custom.historyScope }),
								stepToolImages: actions.stepToolImages,
								...(custom.fetch === undefined ? {} : { send: custom.fetch }),
								history: (request) => alternate.history(request),
								restoreWorkspace: actions.restoreWorkspace,
							}),
						)
					}
				}
			},
			actions,
			{
				supportsImageInput,
				toolResultImageSupport: (request) => {
					const support = toolResultImageSupport(request)
					if (
						support === undefined ||
						!("maxImageChars" in support) ||
						request.harness === "opencode"
					) {
						return support
					}
					return { maxImageChars: actions.ownerToolImageRoom(request) }
				},
				checkModelCredential: async (request, signal) => {
					const id = request.modelCredentialId
					const provider = harnessModelProvider(
						request.harness,
						request.provider,
						request.modelId,
						providerConfig.customProviders,
					)
					return (
						id === undefined ||
						(provider !== undefined && (await modelCredentials?.has(id, provider, signal)) === true)
					)
				},
				graceMs: 10_000,
				markNativeCancelled: (request) => {
					if (request.harness === "opencode") {
						cancelOpenCodeOperation(storage, request.operationId)
					}
				},
				reset: async () => {
					await storage.sync()
					raw.abort("The native harness did not stop after the Session cancelled its turn.")
				},
				keepAlive: (work) => raw.waitUntil(work),
				mcpErrors: (turn) => managedHost?.mcpErrors(turn) ?? [],
				projectLegacyDiscovery: async (request, call, legacy, signal) =>
					managedHost?.projectLegacyDiscovery(request, call, legacy, signal),
				declaredBytes: (turn) => codeModeHost?.declaredBytes(turn),
				subagentUsage,
				cleanupOperation: (operationId) => {
					subagentHost?.cleanupOperation(operationId)
					clearSubagentOperationState(storage, operationId)
				},
			},
			previews,
		)
		return {
			watchPreviews: (asked: string) =>
				asked === raw.id.name ? Stream.fromPubSub(previewPackets) : Stream.empty,
			fetch: (request: Request) => relay.fetch(request),
			runTurn: (request: HarnessTurnRequest) => Effect.promise(() => alternate.run(request)),
			recoverTurn: (operation: string, segment?: number) =>
				Effect.promise(() => alternate.recover(operation, segment)),
			abortTurn: (operation: string) => Effect.promise(() => alternate.abort(operation)),
			pauseUsage: (operation: string, pause: string, segment?: number) =>
				Effect.sync(() => alternate.pauseUsage(operation, pause, segment)),
			answerCall: (toolUseId: string, answer: typeof HarnessActionAnswer.Type) =>
				Effect.suspend(() => {
					const outcome = alternate.answerCall(toolUseId, answer)
					return typeof outcome === "string" ? Effect.succeed(outcome) : Effect.fail(outcome)
				}),
			pendingToolResultImages: (toolUseId) =>
				Effect.sync(() => alternate.pendingToolResultImages(toolUseId)),
			closeUnsubmittedTurn: (operation: string) =>
				Effect.sync(() => alternate.closeUnsubmitted(operation)),
			alarm: () =>
				Effect.promise(async () => {
					try {
						await Promise.all([relay.recoverUsage(), receipts.recover()])
					} finally {
						await alternate.alarm()
					}
				}),
		}
	})
