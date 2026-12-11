import { CodexAppServerClient } from "@jaminzhou/codex-app-server-client"
import * as Schema from "effect/Schema"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { nativeToolAliases } from "../../src/Protocol/Native.ts"
import type {
	NativeHistoricalToolTurn,
	NativeObservedTool,
	NativeToolCallItem,
} from "../../src/Protocol/Native.ts"
import type { HarnessImage } from "../../src/Protocol/ImageInput.ts"
import type { AgentEffort } from "../../src/Protocol/ModelEffort.ts"
import { forwardedHarnessEnv, linkHarnessSkills, runtimeCaEnv } from "./HarnessEnv.ts"
import { executeInlineCheckfuTool } from "./InlineTool.ts"
import { createObservedToolReporter, toObservedToolInput } from "./ObservedTools.ts"
import { openStepMcp } from "./StepMcp.ts"
import { toolArgumentRefusal } from "./ToolArguments.ts"

const provider = "checkfu"
const routeToken = "CHECKFU_CODEX_ROUTE_TOKEN"
const mcpRouteToken = "CHECKFU_CODEX_MCP_TOKEN"
const codexCheckfuNamespace = "mcp__checkfu"
const codexVersion = "0.160.1"
const PAUSE_BATCH_QUIESCE_MS = 50
const validToolIdentifier = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value)
const codexPath = fileURLToPath(
	new URL("./bin/codex.js", import.meta.resolve("@openai/codex/package.json")),
)

const decodeArguments = Schema.decodeUnknownSync(Schema.JsonObject)
const decodeThread = Schema.decodeUnknownSync(
	Schema.Struct({
		thread: Schema.Struct({ id: Schema.String, cliVersion: Schema.String }),
		cwd: Schema.String,
		model: Schema.String,
		modelProvider: Schema.String,
		approvalPolicy: Schema.Literal("never"),
		sandbox: Schema.Struct({
			type: Schema.Literal("readOnly"),
			networkAccess: Schema.Literal(false),
		}),
	}),
)

const decodeNativeThread = Schema.decodeUnknownSync(
	Schema.Struct({
		thread: Schema.Struct({ id: Schema.String, cliVersion: Schema.String }),
		cwd: Schema.String,
		model: Schema.String,
		modelProvider: Schema.String,
		approvalPolicy: Schema.Literal("never"),
	}),
)

const imageUrl = ({ media_type, data }: HarnessImage) => `data:${media_type};base64,${data}`

export const codexEffort = (effort: AgentEffort | undefined) =>
	effort === "max" ? "xhigh" : effort

export interface CodexStepRequest {
	readonly model: string
	readonly effort?: AgentEffort
	readonly instructions: string
	readonly input: string
	readonly images?: ReadonlyArray<HarnessImage>
	readonly history: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>
	readonly toolHistory?: ReadonlyArray<NativeHistoricalToolTurn>
	readonly tools: ReadonlyArray<{
		readonly name: string
		readonly description: string
		readonly parameters: Schema.JsonObject
		readonly readOnlyHint?: boolean
	}>
	readonly results: ReadonlyArray<{
		readonly id: string
		readonly name: string
		readonly arguments: Schema.JsonObject
		readonly text: string
		readonly isError: boolean
	}>
	readonly relay: { readonly origin: string; readonly token: string }
	readonly signal: AbortSignal
	readonly env?: Readonly<Record<string, string>>
	/** When set, runs Codex in G2 native mode with persistent thread, workspace-write, and native tools. */
	readonly nativeMode?: {
		readonly workspaceDir: string
		readonly allowWebSearch: boolean
		readonly codexHome?: string
		readonly threadId?: string
		readonly disabledBuiltins?: ReadonlyArray<string>
	}
}

type ToolCall = {
	readonly type: "tool_call"
	readonly id: string
	readonly name: string
	readonly arguments: Schema.JsonObject
	readonly observedTools?: ReadonlyArray<NativeObservedTool>
	readonly codexThreadId?: string
}

type ToolCalls = {
	readonly type: "tool_calls"
	readonly calls: ReadonlyArray<NativeToolCallItem>
	readonly observedTools?: ReadonlyArray<NativeObservedTool>
	readonly codexThreadId?: string
}

export type CodexStepResult =
	| {
			readonly type: "reply"
			readonly text: string
			readonly observedTools?: ReadonlyArray<NativeObservedTool>
			readonly codexThreadId?: string
	  }
	| ToolCall
	| ToolCalls

interface CodexPausedMeta {
	readonly turnId: string
	readonly injectedCount: number
	readonly userInjected: boolean
}

interface CodexThreadMetaEntry {
	readonly signature: string
	readonly paused?: CodexPausedMeta
}

const isPausedMeta = (value: unknown): value is CodexPausedMeta =>
	typeof value === "object" &&
	value !== null &&
	"turnId" in value &&
	typeof value.turnId === "string" &&
	value.turnId.length > 0 &&
	"injectedCount" in value &&
	typeof value.injectedCount === "number" &&
	Number.isInteger(value.injectedCount) &&
	value.injectedCount >= 0 &&
	"userInjected" in value &&
	typeof value.userInjected === "boolean"

const modelMessage = (role: "user" | "assistant", text: string) => ({
	type: "message",
	role,
	content: [{ type: role === "user" ? "input_text" : "output_text", text }],
})

const userMessageItem = (input: string, images?: ReadonlyArray<HarnessImage>) => ({
	type: "message",
	role: "user",
	content: [
		{ type: "input_text", text: input },
		...(images ?? []).map((image) => ({ type: "input_image", image_url: imageUrl(image) })),
	],
})

const resultItems = (results: CodexStepRequest["results"], aliases: ReadonlyMap<string, string>) =>
	results.flatMap(({ id, name, arguments: input, text, isError }) => {
		const alias = aliases.get(name)
		if (alias === undefined) {
			throw new Error("A retained Codex result has no admitted tool.")
		}
		return [
			{
				type: "function_call",
				call_id: id,
				namespace: codexCheckfuNamespace,
				name: alias,
				arguments: JSON.stringify(input),
			},
			{
				type: "function_call_output",
				call_id: id,
				output: isError ? `Tool error: ${text}` : text,
			},
		]
	})

const historyItems = (
	{ history, toolHistory, input, images, results }: CodexStepRequest,
	aliases: ReadonlyMap<string, string>,
) => {
	const toolsByExchange = new Map(
		(toolHistory ?? []).map((entry) => [entry.historyIndex, entry.results] as const),
	)
	const earlier: Array<Schema.JsonObject> = []
	for (let index = 0; index < history.length; index += 1) {
		const entry = history[index]
		if (entry === undefined) {
			continue
		}
		earlier.push(modelMessage(entry.role, entry.text))
		if (entry.role === "user" && index % 2 === 0) {
			const exchangeResults = toolsByExchange.get(index / 2)
			if (exchangeResults !== undefined) {
				for (const item of exchangeResults) {
					const toolName = aliases.get(item.name) ?? item.name
					earlier.push(
						{
							type: "function_call",
							call_id: item.id,
							name: toolName,
							arguments: JSON.stringify(item.arguments),
						},
						{
							type: "function_call_output",
							call_id: item.id,
							output: item.isError ? `Tool error: ${item.text}` : item.text,
						},
					)
				}
			}
		}
	}
	if (results.length === 0) {
		return earlier
	}
	return [...earlier, userMessageItem(input, images), ...resultItems(results, aliases)]
}

export const runCodexStep = async (request: CodexStepRequest): Promise<CodexStepResult> => {
	const { model, effort, instructions, tools, relay, signal, results, nativeMode } = request
	signal.throwIfAborted()
	const isG2Native = nativeMode !== undefined
	const tempDir =
		isG2Native && nativeMode.codexHome !== undefined
			? undefined
			: await mkdtemp(join(await realpath(tmpdir()), "checkfu-codex-"))
	const cwd = nativeMode?.workspaceDir ?? tempDir
	const codexHome = nativeMode?.codexHome ?? tempDir
	if (cwd === undefined || codexHome === undefined) {
		throw new Error("Codex needs a workspace directory.")
	}
	if (isG2Native) {
		await mkdir(cwd, { recursive: true })
		await mkdir(codexHome, { recursive: true })
		await linkHarnessSkills(
			join(process.env["HOME"] ?? "/home/harness", ".codex", "skills"),
			join(codexHome, "skills"),
		)
	}
	const binding = `model_providers.${provider}`
	const catalog = nativeToolAliases(tools)
	const names = new Map(catalog.map(({ name, alias }) => [alias, name]))
	const aliases = new Map(catalog.map(({ name, alias }) => [name, alias]))
	const completion = Promise.withResolvers<CodexStepResult>()
	const engine = new AbortController()
	const parked = new AbortController()
	const activeSignal = AbortSignal.any([engine.signal, signal])
	let threadId: string | undefined
	let activeTurnId: string | undefined
	let requestedTurn: string | undefined
	let waiting = false
	let resumedExistingThread = false
	let currentUserInjected = results.length > 0
	let currentInjectedCount = results.length
	const inlineIds = new Set<string>()
	const pausedCalls: Array<NativeToolCallItem> = []
	let inFlight = 0
	let quiesceTimer: ReturnType<typeof setTimeout> | undefined
	let settlingPaused = false
	const observed = createObservedToolReporter({ relay, signal })
	const messages = new Map<
		string,
		{ readonly text: string; readonly phase: "commentary" | "final_answer" | undefined }
	>()
	const reject = (message: string) => completion.reject(new Error(message))
	const abort = () => completion.reject(signal.reason)
	const clearQuiesce = () => {
		if (quiesceTimer !== undefined) {
			clearTimeout(quiesceTimer)
			quiesceTimer = undefined
		}
	}
	const metaPath = join(codexHome, ".checkfu-thread-meta.json")
	const toolSignature = JSON.stringify(catalog.map(({ name, alias }) => [name, alias]))
	const readThreadMeta = async (): Promise<Record<string, CodexThreadMetaEntry>> => {
		try {
			const raw = await readFile(metaPath, "utf8")
			const parsed: unknown = JSON.parse(raw)
			if (Schema.is(Schema.JsonObject)(parsed)) {
				const entries: Record<string, CodexThreadMetaEntry> = {}
				for (const [key, value] of Object.entries(parsed)) {
					if (typeof value === "string") {
						entries[key] = { signature: value }
					} else if (Schema.is(Schema.JsonObject)(value)) {
						const signature = value["signature"]
						if (typeof signature === "string") {
							const rawPaused = value["paused"]
							const paused = isPausedMeta(rawPaused) ? rawPaused : undefined
							entries[key] = {
								signature,
								...(paused === undefined ? {} : { paused }),
							}
						}
					}
				}
				return entries
			}
		} catch {
			// Ignore absent or unreadable metadata.
		}
		return {}
	}
	const writeThreadMeta = async (id: string, paused?: CodexPausedMeta) => {
		if (!isG2Native) {
			return
		}
		const meta = await readThreadMeta()
		meta[id] = {
			signature: toolSignature,
			...(paused === undefined ? {} : { paused }),
		}
		await writeFile(metaPath, JSON.stringify(meta), { mode: 0o600 }).catch(() => undefined)
	}
	const flushPaused = async () => {
		if (settlingPaused || inFlight > 0 || pausedCalls.length === 0) {
			return
		}
		settlingPaused = true
		waiting = true
		const pausedTurnId = requestedTurn ?? activeTurnId
		if (
			isG2Native &&
			resumedExistingThread &&
			threadId !== undefined &&
			pausedTurnId !== undefined
		) {
			await writeThreadMeta(threadId, {
				turnId: pausedTurnId,
				injectedCount: currentInjectedCount,
				userInjected: currentUserInjected,
			})
		}
		const observedTools = observed.list()
		const [only] = pausedCalls
		if (pausedCalls.length === 1 && only !== undefined) {
			completion.resolve({
				type: "tool_call",
				id: only.id,
				name: only.name,
				arguments: only.arguments,
				...(observedTools.length === 0 ? {} : { observedTools }),
			})
			return
		}
		completion.resolve({
			type: "tool_calls",
			calls: [...pausedCalls],
			...(observedTools.length === 0 ? {} : { observedTools }),
		})
	}
	const schedulePauseFlush = () => {
		clearQuiesce()
		if (settlingPaused || inFlight > 0 || pausedCalls.length === 0) {
			return
		}
		quiesceTimer = setTimeout(() => {
			quiesceTimer = undefined
			void flushPaused()
		}, PAUSE_BATCH_QUIESCE_MS)
	}
	const mcpToken = catalog.length === 0 ? undefined : randomUUID()
	const mcp =
		mcpToken === undefined
			? undefined
			: await openStepMcp({
					token: mcpToken,
					tools: catalog.map(({ name, alias, description, parameters, readOnlyHint }) => ({
						name: alias,
						description: `Checkfu tool ${name}. ${description}`,
						parameters,
						...(readOnlyHint === true ? { readOnlyHint: true } : {}),
					})),
					call: async (alias, arguments_, callSignal, meta) => {
						activeSignal.throwIfAborted()
						const name = names.get(alias)
						const metaThreadId =
							typeof meta?.["threadId"] === "string" ? meta["threadId"] : undefined
						const turnMeta = meta?.["x-codex-turn-metadata"]
						const metaTurnId =
							typeof turnMeta === "object" &&
							turnMeta !== null &&
							"turn_id" in turnMeta &&
							typeof turnMeta.turn_id === "string"
								? turnMeta.turn_id
								: undefined
						const callId = validToolIdentifier(meta?.["callId"]) ? meta["callId"] : randomUUID()
						if (
							waiting ||
							(metaThreadId !== undefined && threadId !== undefined && metaThreadId !== threadId) ||
							name === undefined ||
							inlineIds.has(callId) ||
							results.some((result) => result.id === callId) ||
							pausedCalls.some((entry) => entry.id === callId)
						) {
							reject("Codex requested an unavailable or repeated tool call.")
							const waitClose = AbortSignal.any([parked.signal, callSignal])
							waitClose.throwIfAborted()
							await once(waitClose, "abort")
							throw new Error("The Checkfu tool was not settled.")
						}
						const decodedArgs = decodeArguments(arguments_)
						const refusal = toolArgumentRefusal(name, decodedArgs)
						if (refusal !== undefined) {
							return { text: refusal, isError: true }
						}
						clearQuiesce()
						inFlight += 1
						let settledInline = false
						try {
							if (isG2Native) {
								const inline = await executeInlineCheckfuTool(
									relay,
									{ id: callId, name, arguments: decodedArgs },
									AbortSignal.any([activeSignal, callSignal]),
								)
								if (inline.kind === "result") {
									inlineIds.add(callId)
									settledInline = true
									return {
										text: inline.text,
										isError: inline.isError,
										...(inline.content === undefined ? {} : { content: inline.content }),
									}
								}
							}
							requestedTurn = metaTurnId ?? activeTurnId ?? requestedTurn
							pausedCalls.push({ id: callId, name, arguments: decodedArgs })
						} finally {
							inFlight -= 1
							if (inFlight === 0 && pausedCalls.length > 0) {
								schedulePauseFlush()
							}
						}
						if (settledInline) {
							throw new Error("Unreachable inline settlement.")
						}
						const waitClose = AbortSignal.any([parked.signal, callSignal])
						waitClose.throwIfAborted()
						await once(waitClose, "abort")
						throw new Error("The Checkfu tool was not settled.")
					},
				})
	// The app-server client merges this override with the daemon's environment.
	const environment: NodeJS.ProcessEnv = {}
	for (const name of Object.keys(process.env)) {
		environment[name] = undefined
	}
	const native = new CodexAppServerClient({
		codexPath,
		cwd,
		capabilities: { experimentalApi: true },
		configOverrides: [
			`${binding}.name="Checkfu model route"`,
			`${binding}.base_url=${JSON.stringify(new URL("/v1", relay.origin).href)}`,
			`${binding}.wire_api="responses"`,
			`${binding}.env_key="${routeToken}"`,
			`${binding}.requires_openai_auth=false`,
			// The relay owns admission. Codex must not resend a provider request.
			`${binding}.request_max_retries=0`,
			`${binding}.stream_max_retries=0`,
			...(mcp === undefined
				? []
				: [
						`mcp_servers.checkfu.url=${JSON.stringify(mcp.url)}`,
						`mcp_servers.checkfu.bearer_token_env_var="${mcpRouteToken}"`,
						`mcp_servers.checkfu.required=true`,
						`mcp_servers.checkfu.startup_timeout_sec=30`,
						`mcp_servers.checkfu.default_tools_approval_mode="approve"`,
						`mcp_servers.checkfu.supports_parallel_tool_calls=true`,
						`mcp_servers.checkfu.tool_timeout_sec=360`,
					]),
			isG2Native
				? 'shell_environment_policy.inherit="all"'
				: 'shell_environment_policy.inherit="core"',
			...(isG2Native
				? ['shell_environment_policy.exclude=["CHECKFU_NATIVE_*","CHECKFU_CODEX_*","CODEX_*"]']
				: []),
			// App Server warms up plugins before opening a thread.
			"features.plugins=false",
			"skills.bundled.enabled=false",
			`skills.include_instructions=${isG2Native ? "true" : "false"}`,
		],
		env: {
			...environment,
			...(isG2Native ? forwardedHarnessEnv(request.env) : {}),
			...runtimeCaEnv(),
			HOME: codexHome,
			PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
			CODEX_HOME: codexHome,
			CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: "1",
			[routeToken]: relay.token,
			...(mcpToken === undefined ? {} : { [mcpRouteToken]: mcpToken }),
		},
	})
	// Install the observer before opening the thread. The engine may emit a request
	// before the RPC that started the turn resolves.
	void completion.promise.catch(() => undefined)
	signal.addEventListener("abort", abort, { once: true })
	native.onServerRequest(() => {
		reject("Codex requested an action outside the Checkfu tool catalog.")
		return new Promise<never>(() => {})
	})
	native.onNotification("turn/started", (params) => {
		if (params.threadId === threadId) {
			activeTurnId = params.turn.id
		}
	})
	native.onNotification("item/completed", (params) => {
		const { item } = params
		if (params.threadId !== threadId) {
			return
		}
		if (item.type === "agentMessage") {
			const prior = messages.get(item.id)
			if (prior?.phase === "final_answer" && item.phase !== "final_answer") {
				return
			}
			messages.set(item.id, { text: item.text, phase: item.phase ?? prior?.phase })
			return
		}
		if (!isG2Native) {
			return
		}
		if (item.type === "commandExecution") {
			void observed.record({
				id: item.id,
				name: "shell",
				input: { command: item.command, cwd: item.cwd },
				output: item.aggregatedOutput ?? "",
				isError: item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0),
			})
		} else if (item.type === "fileChange") {
			void observed.record({
				id: item.id,
				name: "apply_patch",
				input: {
					paths: item.changes.map((change) => change.path),
				},
				output: item.changes.map((change) => `${change.kind.type}: ${change.path}`).join("\n"),
				isError: item.status === "failed",
			})
		} else if (item.type === "webSearch") {
			void observed.record({
				id: item.id,
				name: "web_search",
				input: { query: item.query },
				output: JSON.stringify(item.action ?? {}),
				isError: false,
			})
		} else if (item.type === "mcpToolCall" && item.server !== "checkfu") {
			void observed.record({
				id: item.id,
				name: `${item.server}:${item.tool}`,
				input: toObservedToolInput(item.arguments, true),
				output: item.error !== null ? item.error.message : JSON.stringify(item.result ?? {}),
				isError: item.status === "failed" || item.error !== null,
			})
		}
	})
	native.onNotification("turn/completed", (params) => {
		if (params.threadId !== threadId || waiting) {
			return
		}
		requestedTurn = params.turn.id
		if (params.turn.status !== "completed") {
			reject("Codex did not complete the admitted step.")
			return
		}
		const collected = [...messages.values()].filter(({ phase }) => phase !== "commentary")
		const final = collected.filter(({ phase }) => phase === "final_answer")
		const observedTools = observed.list()
		const finishedThreadId = threadId
		void (
			isG2Native && finishedThreadId !== undefined
				? writeThreadMeta(finishedThreadId)
				: Promise.resolve()
		).finally(() => {
			completion.resolve({
				type: "reply",
				text: (final.length === 0 ? collected : final)
					.flatMap(({ text }) => (text === "" ? [] : [text]))
					.join("\n\n"),
				...(observedTools.length === 0 ? {} : { observedTools }),
				...(isG2Native && finishedThreadId !== undefined
					? { codexThreadId: finishedThreadId }
					: {}),
			})
		})
	})
	native.onError((error) => completion.reject(error))
	try {
		signal.throwIfAborted()
		await native.connect()
		signal.throwIfAborted()
		const options = { signal }
		let itemsToInject: Array<unknown> = []
		if (isG2Native) {
			const disabledBuiltins = new Set(nativeMode.disabledBuiltins ?? [])
			const shellDisabled = disabledBuiltins.has("bash")
			// Codex already runs inside Checkfu's isolated container sandbox with root-owned
			// read-only mounts, egress interception, and relay-enforced tool allowlists.
			// Codex's nested Linux bubblewrap sandbox fails inside containers without CAP_NET_ADMIN.
			const sandbox = "danger-full-access" as const
			const g2Config = {
				web_search: nativeMode.allowWebSearch ? ("live" as const) : ("disabled" as const),
				features: {
					memories: false,
					multi_agent: false,
					apps: false,
					plugins: false,
					browser_use: false,
					computer_use: false,
					image_generation: false,
					...(shellDisabled ? { shell_tool: false } : {}),
				},
			}
			const threadMeta = await readThreadMeta()
			const savedEntry =
				nativeMode.threadId === undefined ? undefined : threadMeta[nativeMode.threadId]
			const signatureMatches = savedEntry === undefined || savedEntry.signature === toolSignature
			const canResumeFreshTurn =
				nativeMode.threadId !== undefined &&
				results.length === 0 &&
				savedEntry?.paused === undefined &&
				signatureMatches
			const canRevertPausedTurn =
				nativeMode.threadId !== undefined &&
				results.length > 0 &&
				savedEntry?.paused !== undefined &&
				results.length >= savedEntry.paused.injectedCount &&
				signatureMatches
			const startNativeThread = async () =>
				decodeNativeThread(
					await native.request(
						"thread/start",
						{
							cwd,
							model,
							modelProvider: provider,
							sandbox,
							approvalPolicy: "never",
							ephemeral: false,
							developerInstructions: instructions,
							config: g2Config,
						},
						options,
					),
				)
			let thread: typeof decodeNativeThread extends (x: unknown) => infer R ? R : never
			if (
				canRevertPausedTurn &&
				nativeMode.threadId !== undefined &&
				savedEntry?.paused !== undefined
			) {
				try {
					thread = decodeNativeThread(
						await native.request(
							"thread/resume",
							{
								threadId: nativeMode.threadId,
								cwd,
								model,
								modelProvider: provider,
								sandbox,
								approvalPolicy: "never",
								developerInstructions: instructions,
								config: g2Config,
							},
							options,
						),
					)
					await native.request(
						"thread/revert",
						{ threadId: thread.thread.id, beforeTurnId: savedEntry.paused.turnId },
						options,
					)
					resumedExistingThread = true
					itemsToInject = [
						...(savedEntry.paused.userInjected
							? []
							: [userMessageItem(request.input, request.images)]),
						...resultItems(results.slice(savedEntry.paused.injectedCount), aliases),
					]
					currentUserInjected = true
					currentInjectedCount = results.length
				} catch {
					thread = await startNativeThread()
					resumedExistingThread = false
					itemsToInject = historyItems(request, aliases)
					currentUserInjected = true
					currentInjectedCount = results.length
				}
			} else if (canResumeFreshTurn && nativeMode.threadId !== undefined) {
				try {
					thread = decodeNativeThread(
						await native.request(
							"thread/resume",
							{
								threadId: nativeMode.threadId,
								cwd,
								model,
								modelProvider: provider,
								sandbox,
								approvalPolicy: "never",
								developerInstructions: instructions,
								config: g2Config,
							},
							options,
						),
					)
					resumedExistingThread = true
					itemsToInject = []
					currentUserInjected = false
					currentInjectedCount = 0
				} catch {
					thread = await startNativeThread()
					resumedExistingThread = false
					itemsToInject = historyItems(request, aliases)
					currentUserInjected = false
					currentInjectedCount = 0
				}
			} else {
				thread = await startNativeThread()
				resumedExistingThread = false
				itemsToInject = historyItems(request, aliases)
				currentUserInjected = results.length > 0
				currentInjectedCount = results.length
			}
			if (
				thread.thread.cliVersion !== codexVersion ||
				thread.model !== model ||
				thread.modelProvider !== provider
			) {
				throw new Error("Codex returned an unexpected model, path, or runtime version.")
			}
			threadId = thread.thread.id
			if (!resumedExistingThread) {
				await writeThreadMeta(threadId)
			}
		} else {
			const thread = decodeThread(
				await native.request(
					"thread/start",
					{
						cwd,
						model,
						modelProvider: provider,
						sandbox: "read-only",
						approvalPolicy: "never",
						ephemeral: true,
						developerInstructions: instructions,
						config: {
							web_search: "disabled",
							features: {
								memories: false,
								multi_agent: false,
								apps: false,
								plugins: false,
								browser_use: false,
								computer_use: false,
								view_image: false,
								image_generation: false,
								shell_tool: false,
							},
						},
					},
					options,
				),
			)
			if (
				thread.thread.cliVersion !== codexVersion ||
				thread.model !== model ||
				thread.modelProvider !== provider ||
				thread.cwd !== cwd
			) {
				throw new Error("Codex returned an unexpected model, path, or runtime version.")
			}
			threadId = thread.thread.id
			itemsToInject = historyItems(request, aliases)
		}
		if (itemsToInject.length > 0) {
			await native.request("thread/inject_items", { threadId, items: itemsToInject }, options)
		}
		const clampedEffort = codexEffort(effort)
		const started = await native.turnStart(
			{
				threadId,
				...(clampedEffort === undefined ? {} : { effort: clampedEffort }),
				input:
					results.length > 0
						? []
						: [
								{
									type: "text",
									text: request.input,
									text_elements: [],
								},
								...(request.images ?? []).map((image) => ({
									type: "image" as const,
									url: imageUrl(image),
								})),
							],
			},
			options,
		)
		activeTurnId = started.turn.id
		const result = await completion.promise
		if (requestedTurn !== undefined && requestedTurn !== started.turn.id) {
			throw new Error("Codex returned a result from a different turn.")
		}
		signal.throwIfAborted()
		return result
	} finally {
		clearQuiesce()
		engine.abort()
		signal.removeEventListener("abort", abort)
		await observed.flush()
		try {
			await native.close()
		} finally {
			parked.abort()
			await mcp?.close()
			if (tempDir !== undefined) {
				await rm(tempDir, { recursive: true, force: true })
			}
		}
	}
}
