import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ContentBlock, McpServerHttp } from "@agentclientprotocol/sdk"
import { runAcpSession } from "./AcpSession.ts"
import { runManagedStep } from "./ManagedStep.ts"

const profileModel = "checkfu"
const routeTokenEnv = "CHECKFU_GROK_ROUTE_TOKEN"

const isMcpCall = (input: unknown, title: string) =>
	typeof input === "object" &&
	input !== null &&
	"variant" in input &&
	input.variant === "MCPTool" &&
	"tool_name" in input &&
	input.tool_name === title

interface GrokSessionOptions {
	readonly executable: string
	readonly cwd: string
	readonly home: string
	readonly model: string
	readonly relay: { readonly baseUrl: URL; readonly token: string }
	readonly mcp: Omit<McpServerHttp, "name">
	readonly toolNames: ReadonlySet<string>
	readonly instructions: string
	readonly prompt: ReadonlyArray<ContentBlock>
	readonly signal: AbortSignal
}

const runGrokSession = async (options: GrokSessionOptions) => {
	const { cwd, home, model, relay, mcp, signal } = options
	const profile = join(home, ".grok")
	await mkdir(profile, { recursive: true, mode: 0o700 })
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
			"supports_backend_search = false",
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
	return runAcpSession({
		process: {
			executable: options.executable,
			args: [
				"--disable-web-search",
				"--tools",
				"",
				"agent",
				"--no-leader",
				"--model",
				profileModel,
				"stdio",
			],
			cwd,
			env: {
				HOME: home,
				GROK_HOME: profile,
				PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
				GROK_MEMORY: "0",
				GROK_TITLE_REFRESH: "0",
				[routeTokenEnv]: relay.token,
			},
			signal,
		},
		mcpServers: [{ ...mcp, name: "checkfu", type: "http" }],
		systemPrompt: options.instructions,
		prompt: options.prompt,
		allowTool: ({ toolCall }) =>
			toolCall.kind === "other" &&
			typeof toolCall.title === "string" &&
			tools.has(toolCall.title) &&
			isMcpCall(toolCall.rawInput, toolCall.title),
	})
}

export const runGrokStep = async (
	step: Parameters<typeof runManagedStep>[0] & {
		readonly executable: string
		readonly model: string
		readonly relay: GrokSessionOptions["relay"]
	},
	signal: AbortSignal,
) => {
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
					throw new Error("Grok Build did not finish the Checkfu step.")
				}
				return result.text
			},
		)
	} finally {
		await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
	}
}
