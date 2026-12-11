import { CodexAppServerClient } from "@jaminzhou/codex-app-server-client"
import type { v2 } from "@jaminzhou/codex-app-server-client/protocol"
import * as Schema from "effect/Schema"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { nativeToolAliases } from "../../src/Protocol/Native.ts"
import type { NativeObservedTool } from "../../src/Protocol/Native.ts"
import type { HarnessImage } from "../../src/Protocol/ImageInput.ts"
import type { AgentEffort } from "../../src/Protocol/ModelEffort.ts"
import {
	forwardedHarnessEnv,
	linkHarnessSkills,
	reportObservedTool,
	runtimeCaEnv,
} from "./HarnessEnv.ts"
import { executeInlineCheckfuTool } from "./InlineTool.ts"
import { toolArgumentRefusal } from "./ToolArguments.ts"

const provider = "checkfu"
const routeToken = "CHECKFU_CODEX_ROUTE_TOKEN"
const codexVersion = "0.160.1"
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
	readonly tools: ReadonlyArray<{
		readonly name: string
		readonly description: string
		readonly parameters: Schema.JsonObject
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

export type CodexStepResult =
	| {
			readonly type: "reply"
			readonly text: string
			readonly observedTools?: ReadonlyArray<NativeObservedTool>
			readonly codexThreadId?: string
	  }
	| ToolCall

const toJsonObject = (value: unknown): Schema.JsonObject =>
	Schema.is(Schema.JsonObject)(value) ? value : { value: String(value ?? "") }

const modelMessage = (role: "user" | "assistant", text: string) => ({
	type: "message",
	role,
	content: [{ type: role === "user" ? "input_text" : "output_text", text }],
})

const historyItems = (
	{ history, input, images, results }: CodexStepRequest,
	aliases: ReadonlyMap<string, string>,
) => {
	const earlier = history.map(({ role, text }) => modelMessage(role, text))
	if (results.length === 0) {
		return earlier
	}
	return [
		...earlier,
		{
			type: "message",
			role: "user",
			content: [
				{ type: "input_text", text: input },
				...(images ?? []).map((image) => ({ type: "input_image", image_url: imageUrl(image) })),
			],
		},
		...results.flatMap(({ id, name, arguments: input, text, isError }) => {
			const alias = aliases.get(name)
			if (alias === undefined) {
				throw new Error("A retained Codex result has no admitted tool.")
			}
			return [
				{ type: "function_call", call_id: id, name: alias, arguments: JSON.stringify(input) },
				{
					type: "function_call_output",
					call_id: id,
					output: isError ? `Tool error: ${text}` : text,
				},
			]
		}),
	]
}

export const runCodexStep = async (request: CodexStepRequest): Promise<CodexStepResult> => {
	const { model, effort, instructions, tools, relay, signal, results, nativeMode } = request
	signal.throwIfAborted()
	const isG2Native = nativeMode !== undefined
	const tempDir =
		isG2Native && nativeMode.codexHome !== undefined
			? undefined
			: await mkdtemp(join(await realpath(tmpdir()), "checkfu-codex-"))
	const cwd = nativeMode?.workspaceDir ?? tempDir!
	const codexHome = nativeMode?.codexHome ?? tempDir!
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
		},
	})
	const completion = Promise.withResolvers<CodexStepResult>()
	const closeTool = Promise.withResolvers<v2.DynamicToolCallResponse>()
	let threadId: string | undefined
	let requestedTurn: string | undefined
	let waiting = false
	const inlineIds = new Set<string>()
	const observedTools: Array<NativeObservedTool> = []
	const reporting: Array<Promise<void>> = []
	const recordObserved = (entry: NativeObservedTool) => {
		observedTools.push(entry)
		reporting.push(reportObservedTool(relay.origin, relay.token, entry, signal))
	}
	const messages = new Map<
		string,
		{ readonly text: string; readonly phase: "commentary" | "final_answer" | undefined }
	>()
	const reject = (message: string) => completion.reject(new Error(message))
	const abort = () => completion.reject(signal.reason)
	// Install the observer before opening the thread. The engine may emit a request
	// before the RPC that started the turn resolves.
	void completion.promise.catch(() => undefined)
	signal.addEventListener("abort", abort, { once: true })
	native.onServerRequest((call) => {
		if (call.method !== "item/tool/call") {
			reject("Codex requested an action outside the Checkfu tool catalog.")
		}
		return closeTool.promise
	})
	native.onServerRequest("item/tool/call", async (params) => {
		const name = names.get(params.tool)
		if (
			waiting ||
			params.threadId !== threadId ||
			params.namespace !== null ||
			name === undefined ||
			inlineIds.has(params.callId) ||
			results.some((result) => result.id === params.callId)
		) {
			reject("Codex requested an unavailable or repeated tool call.")
			return closeTool.promise
		}
		const arguments_ = decodeArguments(params.arguments)
		const refusal = toolArgumentRefusal(name, arguments_)
		if (refusal !== undefined) {
			return { success: false, contentItems: [{ type: "inputText", text: refusal }] }
		}
		if (isG2Native) {
			const inline = await executeInlineCheckfuTool(
				relay,
				{ id: params.callId, name, arguments: arguments_ },
				signal,
			)
			if (inline.kind === "result") {
				inlineIds.add(params.callId)
				const contentItems: Array<v2.DynamicToolCallOutputContentItem> =
					inline.content !== undefined && inline.content.length > 0
						? inline.content.map((part) =>
								part.type === "image"
									? { type: "inputImage", imageUrl: `data:${part.mimeType};base64,${part.data}` }
									: { type: "inputText", text: part.text },
							)
						: [{ type: "inputText", text: inline.text }]
				return { success: !inline.isError, contentItems }
			}
		}
		waiting = true
		requestedTurn = params.turnId
		completion.resolve({
			type: "tool_call",
			id: params.callId,
			name,
			arguments: arguments_,
			...(observedTools.length === 0 ? {} : { observedTools }),
		})
		return closeTool.promise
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
			recordObserved({
				id: item.id,
				name: "shell",
				input: { command: item.command, cwd: item.cwd },
				output: item.aggregatedOutput ?? "",
				isError: item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0),
			})
		} else if (item.type === "fileChange") {
			recordObserved({
				id: item.id,
				name: "apply_patch",
				input: {
					paths: item.changes.map((change) => change.path),
				},
				output: item.changes.map((change) => `${change.kind.type}: ${change.path}`).join("\n"),
				isError: item.status === "failed",
			})
		} else if (item.type === "webSearch") {
			recordObserved({
				id: item.id,
				name: "web_search",
				input: { query: item.query },
				output: JSON.stringify(item.action ?? {}),
				isError: false,
			})
		} else if (item.type === "mcpToolCall") {
			recordObserved({
				id: item.id,
				name: `${item.server}:${item.tool}`,
				input: toJsonObject(item.arguments),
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
		const observed = [...messages.values()].filter(({ phase }) => phase !== "commentary")
		const final = observed.filter(({ phase }) => phase === "final_answer")
		completion.resolve({
			type: "reply",
			text: (final.length === 0 ? observed : final)
				.flatMap(({ text }) => (text === "" ? [] : [text]))
				.join("\n\n"),
			...(observedTools.length === 0 ? {} : { observedTools }),
			...(isG2Native && threadId !== undefined ? { codexThreadId: threadId } : {}),
		})
	})
	native.onError((error) => completion.reject(error))
	try {
		signal.throwIfAborted()
		await native.connect()
		signal.throwIfAborted()
		const options = { signal }
		const dynamicTools = catalog.map(({ name, alias, description, parameters }) => ({
			type: "function" as const,
			name: alias,
			description: `Checkfu tool ${name}. ${description}`,
			inputSchema: parameters,
		}))
		let resumedExistingThread = false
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
			const metaPath = join(codexHome, ".checkfu-thread-meta.json")
			const toolSignature = JSON.stringify(catalog.map(({ name, alias }) => [name, alias]))
			const readThreadMeta = async (): Promise<Record<string, string>> => {
				try {
					const raw = await readFile(metaPath, "utf8")
					const parsed: unknown = JSON.parse(raw)
					if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
						return Object.fromEntries(
							Object.entries(parsed).filter(
								(entry): entry is [string, string] => typeof entry[1] === "string",
							),
						)
					}
				} catch {
					// Ignore absent or unreadable metadata.
				}
				return {}
			}
			const writeThreadMeta = async (id: string) => {
				const meta = await readThreadMeta()
				meta[id] = toolSignature
				await writeFile(metaPath, JSON.stringify(meta), { mode: 0o600 }).catch(() => undefined)
			}
			const threadMeta = await readThreadMeta()
			const savedSignature =
				nativeMode.threadId === undefined ? undefined : threadMeta[nativeMode.threadId]
			const canResume =
				nativeMode.threadId !== undefined &&
				results.length === 0 &&
				(savedSignature === undefined || savedSignature === toolSignature)
			let thread: typeof decodeNativeThread extends (x: unknown) => infer R ? R : never
			if (canResume && nativeMode.threadId !== undefined) {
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
				} catch {
					thread = decodeNativeThread(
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
								...(dynamicTools.length === 0 ? {} : { dynamicTools }),
							},
							options,
						),
					)
				}
			} else {
				thread = decodeNativeThread(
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
							...(dynamicTools.length === 0 ? {} : { dynamicTools }),
						},
						options,
					),
				)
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
						dynamicTools,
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
		}
		const items = resumedExistingThread ? [] : historyItems(request, aliases)
		if (items.length > 0) {
			await native.request("thread/inject_items", { threadId, items }, options)
		}
		const clampedEffort = codexEffort(effort)
		const started = await native.turnStart(
			{
				threadId,
				...(clampedEffort === undefined ? {} : { effort: clampedEffort }),
				input: [
					{
						type: "text",
						text:
							results.length === 0
								? request.input
								: "Continue the user's request with the Checkfu tool results in the conversation.",
						text_elements: [],
					},
					...(results.length === 0
						? (request.images ?? []).map((image) => ({
								type: "image" as const,
								url: imageUrl(image),
							}))
						: []),
				],
			},
			options,
		)
		const result = await completion.promise
		if (requestedTurn !== started.turn.id) {
			throw new Error("Codex returned a result from a different turn.")
		}
		signal.throwIfAborted()
		return result
	} finally {
		signal.removeEventListener("abort", abort)
		await Promise.allSettled(reporting)
		try {
			await native.close()
		} finally {
			closeTool.resolve({ success: false, contentItems: [] })
			if (tempDir !== undefined) {
				await rm(tempDir, { recursive: true, force: true })
			}
		}
	}
}
