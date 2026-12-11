import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ContentBlock, McpServerHttp } from "@agentclientprotocol/sdk"
import { managedStepPrompt, NativeEngineFailure } from "../../src/Protocol/Native.ts"
import type { NativeObservedTool, NativeStepResult } from "../../src/Protocol/Native.ts"
import { grokDisabledNativeTools } from "../../src/Protocol/NativeToolAllowlists.ts"
import { runAcpSession } from "./AcpSession.ts"
import {
	forwardedHarnessEnv,
	linkHarnessSkills,
	reportObservedTool,
	runtimeCaEnv,
} from "./HarnessEnv.ts"
import { executeInlineCheckfuTool } from "./InlineTool.ts"
import { directManagedPrompt, runManagedStep } from "./ManagedStep.ts"

const profileModel = "checkfu"
const routeTokenEnv = "CHECKFU_GROK_ROUTE_TOKEN"
const EPHEMERAL_GROK_STATE_ENTRIES = [
	"bundled",
	"docs",
	"logs",
	"runtime",
	"downloads",
	"README.md",
] as const

const grokRuntimeDir = (): string => join(tmpdir(), "checkfu-grok-runtime")

const cleanEphemeralGrokState = async (profile: string): Promise<void> => {
	await Promise.all(
		EPHEMERAL_GROK_STATE_ENTRIES.map((entry) =>
			rm(join(profile, entry), { recursive: true, force: true }).catch(() => undefined),
		),
	)
}

const isMcpCall = (input: unknown, title: string) =>
	typeof input === "object" &&
	input !== null &&
	"variant" in input &&
	input.variant === "MCPTool" &&
	"tool_name" in input &&
	input.tool_name === title

const isWebSearchTitle = (title: string | undefined): boolean => {
	if (title === undefined) {
		return false
	}
	const lower = title.toLowerCase()
	return (
		lower === "websearch" ||
		lower === "web_search" ||
		lower === "search_web" ||
		lower === "searchweb" ||
		lower === "xsearch" ||
		lower === "x_search"
	)
}

interface GrokSessionOptions {
	readonly executable: string
	readonly cwd: string
	readonly home: string
	readonly model: string
	readonly relay: { readonly baseUrl: URL; readonly token: string }
	readonly mcp: Omit<McpServerHttp, "name">
	readonly toolNames: ReadonlySet<string>
	readonly instructions?: string
	readonly prompt: ReadonlyArray<ContentBlock>
	readonly fallbackPrompt?: ReadonlyArray<ContentBlock>
	readonly env?: Readonly<Record<string, string>>
	readonly signal: AbortSignal
	readonly nativeMode?: {
		readonly allowWebSearch: boolean
		readonly sessionId?: string
		readonly disabledBuiltins?: ReadonlyArray<string>
		readonly onSessionId?: (sessionId: string) => void
		readonly onObservedTool?: (tool: NativeObservedTool) => void
	}
}

const runGrokSession = async (options: GrokSessionOptions) => {
	const { cwd, home, model, relay, mcp, signal, nativeMode } = options
	const isG2Native = nativeMode !== undefined
	const allowWebSearch = nativeMode?.allowWebSearch === true
	const disabledNativeTools = isG2Native
		? grokDisabledNativeTools(nativeMode.disabledBuiltins)
		: new Set<string>()
	const profile = join(home, ".grok")
	await mkdir(profile, { recursive: true, mode: 0o700 })
	if (isG2Native) {
		await linkHarnessSkills(
			join(process.env["HOME"] ?? "/home/harness", ".grok", "skills"),
			join(profile, "skills"),
		)
	}
	await writeFile(
		join(profile, "config.toml"),
		[
			"[models]",
			`default = "${profileModel}"`,
			`[model.${profileModel}]`,
			`model = ${JSON.stringify(model)}`,
			`base_url = ${JSON.stringify(relay.baseUrl.href)}`,
			'api_backend = "chat_completions"',
			`env_key = "${routeTokenEnv}"`,
			"max_retries = 0",
			`supports_backend_search = ${allowWebSearch ? "true" : "false"}`,
			"[cli]",
			"auto_update = false",
			"use_leader = false",
			"[subagents]",
			"enabled = false",
			"[memory]",
			"enabled = false",
			...["claude", "cursor"].flatMap((vendor) => [
				`[compat.${vendor}]`,
				"skills = false",
				"rules = false",
				"agents = false",
				"mcps = false",
				"hooks = false",
			]),
			"[features]",
			'telemetry = "off"',
			"title_refresh = false",
			"turn_summary = false",
			"",
		].join("\n"),
		{ mode: 0o600 },
	)
	const tools = new Set([...options.toolNames].map((name) => `checkfu__${name}`))
	const args = [
		...(allowWebSearch ? [] : ["--disable-web-search"]),
		...(isG2Native ? [] : ["--tools", ""]),
		"agent",
		"--no-leader",
		"--model",
		profileModel,
		"stdio",
	]
	try {
		return await runAcpSession({
			process: {
				executable: options.executable,
				args,
				cwd,
				env: {
					...(isG2Native ? forwardedHarnessEnv(options.env) : {}),
					...runtimeCaEnv(),
					HOME: home,
					GROK_HOME: profile,
					GROK_AGENT_HOST_RUNTIME_DIR: grokRuntimeDir(),
					PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
					GROK_MEMORY: "0",
					GROK_TITLE_REFRESH: "0",
					[routeTokenEnv]: relay.token,
				},
				signal,
			},
			mcpServers:
				isG2Native && options.toolNames.size === 0
					? []
					: [{ ...mcp, name: "checkfu", type: "http" }],
			...(options.instructions === undefined ? {} : { systemPrompt: options.instructions }),
			...(nativeMode?.sessionId === undefined ? {} : { resumeSessionId: nativeMode.sessionId }),
			prompt: options.prompt,
			...(options.fallbackPrompt === undefined ? {} : { fallbackPrompt: options.fallbackPrompt }),
			observeNativeTools: isG2Native,
			...(isG2Native
				? {
						onObservedTool: (tool: NativeObservedTool) => {
							nativeMode.onObservedTool?.(tool)
							return reportObservedTool(relay.baseUrl.origin, relay.token, tool, signal)
						},
						...(nativeMode.onSessionId === undefined
							? {}
							: { onSessionId: nativeMode.onSessionId }),
					}
				: {}),
			allowTool: ({ toolCall }) => {
				const title = typeof toolCall.title === "string" ? toolCall.title : undefined
				if (isG2Native) {
					if (!allowWebSearch && isWebSearchTitle(title)) {
						return false
					}
					if (title !== undefined && disabledNativeTools.has(title)) {
						return false
					}
					return true
				}
				return (
					toolCall.kind === "other" &&
					title !== undefined &&
					tools.has(title) &&
					isMcpCall(toolCall.rawInput, title)
				)
			},
		})
	} finally {
		if (isG2Native) {
			await cleanEphemeralGrokState(profile)
		}
	}
}

export const runGrokStep = async (
	step: Parameters<typeof runManagedStep>[0] & {
		readonly executable: string
		readonly model: string
		readonly relay: GrokSessionOptions["relay"]
		readonly env?: Readonly<Record<string, string>>
		readonly nativeMode?: {
			readonly workspaceDir: string
			readonly allowWebSearch: boolean
			readonly homeDir?: string
			readonly sessionId?: string
			readonly disabledBuiltins?: ReadonlyArray<string>
		}
	},
	signal: AbortSignal,
): Promise<NativeStepResult> => {
	if (step.nativeMode !== undefined) {
		const { workspaceDir, allowWebSearch, homeDir, sessionId, disabledBuiltins } = step.nativeMode
		const persistentHome = homeDir ?? join(workspaceDir, "..", ".checkfu-grok-home")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(persistentHome, { recursive: true, mode: 0o700 })
		const imageBlocks = (step.images ?? []).map(({ data, media_type }) => ({
			type: "image" as const,
			data,
			mimeType: media_type,
		}))
		const disabledOption = disabledBuiltins === undefined ? {} : { disabledBuiltins }
		if (step.tools.length === 0) {
			const inputPrompt =
				directManagedPrompt(step, sessionId !== undefined) ?? managedStepPrompt(step)
			const promptText =
				step.instructions !== "" && sessionId === undefined
					? `${step.instructions}\n\n${inputPrompt}`
					: inputPrompt
			const managedFallbackText =
				sessionId !== undefined && (step.history.length > 0 || (step.toolHistory?.length ?? 0) > 0)
					? [step.instructions, managedStepPrompt(step)].filter(Boolean).join("\n\n")
					: undefined
			const result = await runGrokSession({
				executable: step.executable,
				cwd: workspaceDir,
				home: persistentHome,
				model: step.model,
				relay: step.relay,
				mcp: {
					url: new URL("/mcp", step.relay.baseUrl.origin).href,
					headers: [{ name: "Authorization", value: `Bearer ${step.relay.token}` }],
				},
				toolNames: new Set(),
				prompt: [{ type: "text", text: promptText }, ...imageBlocks],
				...(managedFallbackText === undefined
					? {}
					: { fallbackPrompt: [{ type: "text", text: managedFallbackText }, ...imageBlocks] }),
				...(step.env === undefined ? {} : { env: step.env }),
				signal,
				nativeMode: {
					allowWebSearch,
					...disabledOption,
					...(sessionId === undefined ? {} : { sessionId }),
				},
			})
			if (result.stopReason !== "end_turn") {
				throw new NativeEngineFailure({ reason: "acp_incomplete_turn" })
			}
			return {
				type: "reply",
				text: result.text,
				grokSessionId: result.sessionId,
				...(result.observedTools.length > 0 ? { observedTools: result.observedTools } : {}),
			}
		}

		const canResume = step.results.length === 0 && sessionId !== undefined
		let completedSessionId: string | undefined = canResume ? sessionId : undefined
		const observedTools: Array<NativeObservedTool> = []
		const directPrompt = directManagedPrompt(step, sessionId !== undefined)
		const outcome = await runManagedStep(
			step,
			signal,
			async ({ instructions, prompt, mcp, toolNames, signal }) => {
				const result = await runGrokSession({
					executable: step.executable,
					cwd: workspaceDir,
					home: persistentHome,
					model: step.model,
					relay: step.relay,
					mcp: {
						url: mcp.url,
						headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
					},
					toolNames,
					instructions: [
						instructions,
						"Use GetMcpTools to discover tools on the checkfu server, then CallMcpTool to call them.",
						...(step.results.length > 0
							? [
									"The supplied completed tool calls are authoritative. Continue the task using those results.",
								]
							: []),
					]
						.filter(Boolean)
						.join("\n\n"),
					prompt: [{ type: "text", text: prompt }, ...imageBlocks],
					...(canResume &&
					directPrompt !== undefined &&
					(step.history.length > 0 || (step.toolHistory?.length ?? 0) > 0)
						? { fallbackPrompt: [{ type: "text", text: managedStepPrompt(step) }, ...imageBlocks] }
						: {}),
					...(step.env === undefined ? {} : { env: step.env }),
					signal,
					nativeMode: {
						allowWebSearch,
						...disabledOption,
						...(canResume ? { sessionId } : {}),
						onSessionId: (id) => {
							completedSessionId = id
						},
						onObservedTool: (tool) => {
							observedTools.push(tool)
						},
					},
				})
				if (result.stopReason !== "end_turn") {
					throw new NativeEngineFailure({ reason: "acp_incomplete_turn" })
				}
				completedSessionId = result.sessionId
				return result.text
			},
			undefined,
			false,
			{
				execute: (call, callSignal) =>
					executeInlineCheckfuTool(
						{ origin: step.relay.baseUrl.origin, token: step.relay.token },
						call,
						callSignal,
					),
				...(directPrompt === undefined ? {} : { prompt: directPrompt }),
			},
		)
		return {
			...outcome,
			...(completedSessionId === undefined ? {} : { grokSessionId: completedSessionId }),
			...(observedTools.length > 0 ? { observedTools } : {}),
		}
	}

	const home = await mkdtemp(join(tmpdir(), "checkfu-grok-"))
	try {
		const cwd = join(home, "workspace")
		await mkdir(cwd)
		return await runManagedStep(
			step,
			signal,
			async ({ instructions, prompt, mcp, toolNames, signal }) => {
				const result = await runGrokSession({
					executable: step.executable,
					cwd,
					home,
					model: step.model,
					relay: step.relay,
					mcp: {
						url: mcp.url,
						headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
					},
					toolNames,
					instructions: [
						instructions,
						...(toolNames.size === 0
							? []
							: [
									"Use Checkfu's MCP tools for all workspace operations.",
									"Use GetMcpTools to discover tools on the checkfu server, then CallMcpTool to call them.",
								]),
						"The supplied completed tool calls are authoritative. Continue the task using those results.",
					]
						.filter(Boolean)
						.join("\n\n"),
					prompt: [
						{ type: "text", text: prompt },
						...(step.images ?? []).map(({ data, media_type }) => ({
							type: "image" as const,
							data,
							mimeType: media_type,
						})),
					],
					signal,
				})
				if (result.stopReason !== "end_turn") {
					throw new NativeEngineFailure({ reason: "acp_incomplete_turn" })
				}
				return result.text
			},
		)
	} finally {
		await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
	}
}
