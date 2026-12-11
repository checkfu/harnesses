import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as ChildProcess from "effect/process/ChildProcess"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { executeInlineCheckfuTool } from "./InlineTool.ts"
import { directManagedPrompt, runManagedStep } from "./ManagedStep.ts"
import { toolSchemaUri } from "./StepMcp.ts"
import {
	antigravityToolAliases,
	managedStepPrompt,
	NativeObservedTool,
} from "../../src/Protocol/Native.ts"
import type { NativeStepResult } from "../../src/Protocol/Native.ts"
import { antigravityDisabledNativeTools } from "../../src/Protocol/NativeToolAllowlists.ts"
import { antigravityToolSchema } from "./AntigravityToolSchema.ts"
import { forwardedHarnessEnv, runtimeCaEnv } from "./HarnessEnv.ts"

const processLayer = NodeChildProcessSpawner.layer.pipe(
	Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
)

const maxResponseBytes = 1024 * 1024
const forceKillAfter = "1 second"
const script = fileURLToPath(new URL("./antigravity.py", import.meta.url))
const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			text: Schema.String,
			conversation_id: Schema.optionalKey(Schema.String),
			observed_tools: Schema.optionalKey(Schema.Array(NativeObservedTool)),
		}),
	),
)

class AntigravityProcessError extends Data.TaggedError("AntigravityProcessError")<{
	readonly message: string
}> {}

const decodeObservedToolLine = Schema.decodeUnknownOption(Schema.fromJsonString(NativeObservedTool))
const readObservedToolsFile = async (
	filePath: string,
): Promise<ReadonlyArray<NativeObservedTool>> => {
	try {
		const raw = await readFile(filePath, "utf8")
		const seen = new Set<string>()
		const entries: Array<NativeObservedTool> = []
		for (const line of raw.split("\n")) {
			const trimmed = line.trim()
			if (trimmed === "") {
				continue
			}
			const parsed = decodeObservedToolLine(trimmed)
			if (parsed._tag === "Some" && !seen.has(parsed.value.id)) {
				seen.add(parsed.value.id)
				entries.push(parsed.value)
			}
		}
		return entries
	} catch {
		return []
	}
}

interface AntigravityInput {
	readonly model: string
	readonly model_url: string
	readonly state_directory: string
	readonly save_directory: string
	readonly instructions: string
	readonly prompt: string
	readonly fallback_prompt?: string
	readonly images?: NonNullable<Parameters<typeof runManagedStep>[0]["images"]>
	readonly mcp_url?: string
	readonly mcp_token?: string
	readonly lazy_tools: boolean
	readonly max_mcp_output_bytes: number | null
	readonly native_mode?: boolean
	readonly allow_web_search?: boolean
	readonly disabled_tools_extra?: ReadonlyArray<string>
	readonly workspace_dir?: string
	readonly conversation_id?: string
	readonly skills_paths?: ReadonlyArray<string>
	readonly observed_tool_url?: string
	readonly observed_tool_token?: string
	readonly observed_tools_path?: string
}

const runSdk = async (
	python: string,
	home: string,
	cwd: string,
	input: AntigravityInput,
	signal: AbortSignal,
	stepEnv?: Readonly<Record<string, string>>,
) => {
	const env = {
		...(input.native_mode === true ? forwardedHarnessEnv(stepEnv) : {}),
		...runtimeCaEnv(),
		HOME: home,
		PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
	}
	const readResponse = Effect.gen(function* () {
		const child = yield* ChildProcess.make(python, [script], {
			cwd,
			env,
			detached: true,
			forceKillAfter,
			stdin: Stream.make(new TextEncoder().encode(JSON.stringify(input))),
			stderr: "ignore",
		})
		const chunks: Array<Uint8Array> = []
		let bytes = 0
		const drain = Stream.runForEach(child.stdout, (chunk) => {
			bytes += chunk.length
			if (bytes > maxResponseBytes) {
				return Effect.fail(
					new AntigravityProcessError({ message: "Antigravity returned an oversized response." }),
				)
			}
			chunks.push(chunk)
			return Effect.void
		})
		// The SDK can exit while a descendant still holds its stdout pipe open.
		const exit = child.exitCode.pipe(
			Effect.tap(() => child.kill({ forceKillAfter }).pipe(Effect.ignore)),
		)
		const [exitCode] = yield* Effect.all([exit, drain], { concurrency: 2 })
		if (exitCode !== 0) {
			return yield* new AntigravityProcessError({
				message: "Antigravity could not complete the Checkfu step.",
			})
		}
		return decode(Buffer.concat(chunks, bytes).toString("utf8"))
	})
	try {
		return await Effect.runPromise(readResponse.pipe(Effect.scoped, Effect.provide(processLayer)), {
			signal,
		})
	} catch (error) {
		signal.throwIfAborted()
		throw error
	}
}

export const runAntigravityStep = async (
	step: Parameters<typeof runManagedStep>[0] & {
		readonly python: string
		readonly model: string
		readonly modelUrl: URL
		readonly lazyTools?: boolean
		readonly env?: Readonly<Record<string, string>>
		readonly nativeMode?: {
			readonly workspaceDir: string
			readonly allowWebSearch: boolean
			readonly stateDir?: string
			readonly conversationId?: string
			readonly mcpUrl?: string
			readonly mcpToken?: string
			readonly skillsPaths?: ReadonlyArray<string>
			readonly disabledBuiltins?: ReadonlyArray<string>
			readonly observedToolRelay?: { readonly origin: string; readonly token: string }
		}
	},
	signal: AbortSignal,
): Promise<NativeStepResult> => {
	if (step.nativeMode !== undefined) {
		const {
			workspaceDir,
			allowWebSearch,
			stateDir,
			conversationId,
			mcpUrl,
			mcpToken,
			skillsPaths,
			disabledBuiltins,
			observedToolRelay,
		} = step.nativeMode
		const observedFields =
			observedToolRelay === undefined
				? {}
				: {
						observed_tool_url: new URL("/observed-tool", observedToolRelay.origin).href,
						observed_tool_token: observedToolRelay.token,
					}
		const persistentState = stateDir ?? join(workspaceDir, "..", ".checkfu-antigravity-state")
		const saveDir = join(persistentState, "saves")
		await mkdir(workspaceDir, { recursive: true })
		await mkdir(persistentState, { recursive: true, mode: 0o700 })
		await mkdir(saveDir, { recursive: true, mode: 0o700 })
		const lazyTools = step.lazyTools === true
		const disabledExtra = [...antigravityDisabledNativeTools(disabledBuiltins)]
		const disabledField = disabledExtra.length === 0 ? {} : { disabled_tools_extra: disabledExtra }

		if (step.tools.length === 0) {
			const hasCheckfuTools = mcpUrl !== undefined && mcpToken !== undefined
			const outcome = await runSdk(
				step.python,
				persistentState,
				workspaceDir,
				{
					model: step.model,
					model_url: step.modelUrl.href,
					state_directory: persistentState,
					save_directory: saveDir,
					instructions: step.instructions,
					prompt:
						directManagedPrompt(step, conversationId !== undefined) ?? managedStepPrompt(step),
					...(conversationId !== undefined &&
					(step.history.length > 0 || (step.toolHistory?.length ?? 0) > 0)
						? { fallback_prompt: managedStepPrompt(step) }
						: {}),
					...(step.images === undefined ? {} : { images: step.images }),
					...(hasCheckfuTools ? { mcp_url: mcpUrl, mcp_token: mcpToken } : {}),
					lazy_tools: lazyTools,
					max_mcp_output_bytes: lazyTools ? 32_768 : null,
					native_mode: true,
					allow_web_search: allowWebSearch,
					...disabledField,
					...observedFields,
					workspace_dir: workspaceDir,
					...(conversationId === undefined ? {} : { conversation_id: conversationId }),
					...(skillsPaths === undefined ? {} : { skills_paths: skillsPaths }),
				},
				signal,
				step.env,
			)
			return {
				type: "reply",
				text: outcome.text,
				...(outcome.conversation_id !== undefined && outcome.conversation_id !== ""
					? { antigravityConversationId: outcome.conversation_id }
					: {}),
				...(outcome.observed_tools !== undefined && outcome.observed_tools.length > 0
					? { observedTools: outcome.observed_tools }
					: {}),
			}
		}

		const tools = antigravityToolAliases(step.tools).map((tool) => ({
			...tool,
			parameters: antigravityToolSchema(tool.parameters),
		}))
		const canResume = step.results.length === 0 && conversationId !== undefined
		let completedConversationId: string | undefined = canResume ? conversationId : undefined
		let observedTools: ReadonlyArray<NativeObservedTool> = []
		const observedToolsPath = join(persistentState, `.observed-${randomUUID()}.jsonl`)
		const directPrompt = directManagedPrompt(step, conversationId !== undefined)
		try {
			const outcome = await runManagedStep(
				step,
				signal,
				async ({ instructions, prompt, mcp, signal }) => {
					const ran = await runSdk(
						step.python,
						persistentState,
						workspaceDir,
						{
							model: step.model,
							model_url: step.modelUrl.href,
							state_directory: persistentState,
							save_directory: saveDir,
							instructions: [
								instructions,
								lazyTools
									? `Read a tool's input schema with read_resource on the checkfu server at ${toolSchemaUri}<tool-name>. If it returns schema_chunk, follow next_uri while needed. Then call it with call_mcp_tool.`
									: undefined,
								...(step.results.length > 0
									? [
											"The supplied completed tool calls are authoritative. Continue the task using those results.",
										]
									: []),
							]
								.filter(Boolean)
								.join("\n\n"),
							prompt,
							...(canResume &&
							directPrompt !== undefined &&
							(step.history.length > 0 || (step.toolHistory?.length ?? 0) > 0)
								? { fallback_prompt: managedStepPrompt(step) }
								: {}),
							...(step.images === undefined ? {} : { images: step.images }),
							mcp_url: mcp.url,
							mcp_token: mcp.token,
							lazy_tools: lazyTools,
							max_mcp_output_bytes: 65_536,
							native_mode: true,
							allow_web_search: allowWebSearch,
							...disabledField,
							...observedFields,
							observed_tools_path: observedToolsPath,
							workspace_dir: workspaceDir,
							...(canResume ? { conversation_id: conversationId } : {}),
							...(skillsPaths === undefined ? {} : { skills_paths: skillsPaths }),
						},
						signal,
						step.env,
					)
					completedConversationId =
						ran.conversation_id !== undefined && ran.conversation_id !== ""
							? ran.conversation_id
							: completedConversationId
					observedTools = ran.observed_tools ?? []
					return ran.text
				},
				tools,
				lazyTools,
				{
					...(observedToolRelay === undefined
						? {}
						: {
								execute: (call, callSignal) =>
									executeInlineCheckfuTool(observedToolRelay, call, callSignal),
							}),
					...(directPrompt === undefined ? {} : { prompt: directPrompt }),
				},
			)
			const reportedTools =
				observedTools.length > 0 ? observedTools : await readObservedToolsFile(observedToolsPath)
			return {
				...outcome,
				...(completedConversationId === undefined
					? {}
					: { antigravityConversationId: completedConversationId }),
				...(reportedTools.length > 0 ? { observedTools: reportedTools } : {}),
			}
		} finally {
			await rm(observedToolsPath, { force: true }).catch(() => undefined)
		}
	}

	const home = await mkdtemp(join(tmpdir(), "checkfu-antigravity-"))
	try {
		const cwd = join(home, "workspace")
		const stateDirectory = join(home, "state")
		const saveDirectory = join(home, "saves")
		await mkdir(cwd)
		await mkdir(stateDirectory, { recursive: true })
		await mkdir(saveDirectory, { recursive: true })
		const tools = antigravityToolAliases(step.tools).map((tool) => ({
			...tool,
			parameters: antigravityToolSchema(tool.parameters),
		}))
		const lazyTools = step.lazyTools === true
		return await runManagedStep(
			step,
			signal,
			async ({ instructions, prompt, mcp, toolNames, signal }) =>
				(
					await runSdk(
						step.python,
						home,
						cwd,
						{
							model: step.model,
							model_url: step.modelUrl.href,
							state_directory: stateDirectory,
							save_directory: saveDirectory,
							instructions: [
								instructions,
								toolNames.size === 0
									? undefined
									: "Use Checkfu's MCP tools for all workspace operations.",
								lazyTools
									? `Read a tool's input schema with read_resource on the checkfu server at ${toolSchemaUri}<tool-name>. If it returns schema_chunk, follow next_uri while needed. Then call it with call_mcp_tool.`
									: undefined,
								"The supplied completed tool calls are authoritative. Continue the task using those results.",
							]
								.filter(Boolean)
								.join("\n\n"),
							prompt,
							...(step.images === undefined ? {} : { images: step.images }),
							mcp_url: mcp.url,
							mcp_token: mcp.token,
							lazy_tools: lazyTools,
							max_mcp_output_bytes: 65_536,
						},
						signal,
					)
				).text,
			tools,
			lazyTools,
		)
	} finally {
		await rm(home, { recursive: true, force: true })
	}
}
