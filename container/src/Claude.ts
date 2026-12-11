import { isNativeEngineFailure, NativeEngineFailure } from "../../src/Protocol/Native.ts"
import type {
	NativeFailureReason,
	NativeObservedTool,
	NativeToolCallItem,
} from "../../src/Protocol/Native.ts"
import {
	CLAUDE_DISALLOWED_SUBAGENT_TOOLS,
	claudeDisabledNativeTools,
} from "../../src/Protocol/NativeToolAllowlists.ts"
import { query } from "@anthropic-ai/claude-agent-sdk"
import type {
	HookCallback,
	Options,
	SDKResultSuccess,
	SDKUserMessage,
	SessionStore,
	SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type { AgentEffort } from "../../src/Protocol/ModelEffort.ts"
import type { HarnessImage } from "../../src/Protocol/ImageInput.ts"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { forwardedHarnessEnv, linkHarnessSkills, runtimeCaEnv } from "./HarnessEnv.ts"
import { executeInlineCheckfuTool } from "./InlineTool.ts"
import {
	createObservedToolReporter,
	serializeToolOutput,
	toObservedToolInput,
} from "./ObservedTools.ts"
import { toolArgumentRefusal } from "./ToolArguments.ts"

const claudeCodeVersion = "2.1.332"
const toolPrefix = "mcp__checkfu__"
const claudeDisallowedSubagentTools: ReadonlySet<string> = new Set(CLAUDE_DISALLOWED_SUBAGENT_TOOLS)
const decodeToolArguments = Schema.decodeUnknownSync(Schema.JsonObject)

const processFailure = (error: unknown): NativeFailureReason | undefined => {
	if (!Predicate.hasProperty(error, "errorClass")) {
		return undefined
	}
	switch (error.errorClass) {
		case "process_killed_by_signal":
			return "claude_process_killed"
		case "process_exited_nonzero":
			return "claude_process_exit"
		case "spawn_failed":
			return "claude_spawn_failure"
		default:
			return undefined
	}
}

export interface ClaudeStepRequest {
	readonly cwd: string
	readonly model: string
	readonly effort?: AgentEffort
	readonly instructions: string
	readonly sessionId: string
	readonly resume: boolean
	readonly input:
		| {
				readonly type: "prompt"
				readonly text: string
				readonly images?: ReadonlyArray<HarnessImage>
		  }
		| {
				readonly type: "tool_result"
				readonly id: string
				readonly alias: string
				readonly arguments: Schema.JsonObject
		  }
	readonly relay: { readonly origin: string; readonly token: string }
	readonly fallbackPrompt?: {
		readonly text: string
		readonly images?: ReadonlyArray<HarnessImage>
	}
	readonly toolAliases: ReadonlyMap<string, string>
	readonly transcript: SessionStore
	readonly signal: AbortSignal
	readonly env?: Readonly<Record<string, string>>
	/** When set, runs Claude Code in G2 native mode with built-in workspace tools & preset prompt. */
	readonly nativeMode?: {
		readonly workspaceDir: string
		readonly allowWebSearch: boolean
		readonly homeDir?: string
		readonly mcpMode?: "live" | "defer"
		readonly disabledBuiltins?: ReadonlyArray<string>
	}
}

interface ToolCall {
	readonly id: string
	readonly alias: string
	readonly arguments: Schema.JsonObject
}

export type ClaudeStepResult =
	| {
			readonly type: "reply"
			readonly text: string
			readonly observedTools?: ReadonlyArray<NativeObservedTool>
	  }
	| {
			readonly type: "tool_call"
			readonly id: string
			readonly name: string
			readonly arguments: Schema.JsonObject
			readonly observedTools?: ReadonlyArray<NativeObservedTool>
	  }
	| {
			readonly type: "tool_calls"
			readonly calls: ReadonlyArray<NativeToolCallItem>
			readonly observedTools?: ReadonlyArray<NativeObservedTool>
	  }

const pendingDeferredToolUseIds = (
	entries: ReadonlyArray<SessionStoreEntry> | null,
): ReadonlySet<string> => {
	const pending = new Set<string>()
	if (entries === null || entries.length === 0) {
		return pending
	}
	for (const entry of entries) {
		const record: unknown = entry
		if (!Predicate.isObject(record)) {
			continue
		}
		if (record["type"] === "attachment") {
			const attachment = record["attachment"]
			if (
				Predicate.isObject(attachment) &&
				attachment["type"] === "hook_deferred_tool" &&
				typeof attachment["toolUseID"] === "string"
			) {
				pending.add(attachment["toolUseID"])
			}
			continue
		}
		const message = record["message"]
		if (!Predicate.isObject(message)) {
			continue
		}
		const content = message["content"]
		if (!Array.isArray(content)) {
			continue
		}
		for (const block of content) {
			if (
				Predicate.isObject(block) &&
				block["type"] === "tool_result" &&
				typeof block["tool_use_id"] === "string"
			) {
				pending.delete(block["tool_use_id"])
			}
		}
	}
	return pending
}

export const runClaudeStep = async (request: ClaudeStepRequest): Promise<ClaudeStepResult> => {
	const {
		cwd,
		model,
		effort,
		instructions,
		sessionId,
		resume,
		relay,
		toolAliases,
		transcript,
		signal,
		nativeMode,
	} = request
	const isG2Native = nativeMode !== undefined
	const effectiveCwd = nativeMode?.workspaceDir ?? cwd
	const mcpMode = nativeMode?.mcpMode ?? (isG2Native ? "live" : "defer")
	const disabledNativeTools = isG2Native
		? claudeDisabledNativeTools(nativeMode.disabledBuiltins)
		: new Set<string>()
	signal.throwIfAborted()
	if (request.input.type === "tool_result" && !resume) {
		throw new NativeEngineFailure({ reason: "claude_replay_missing" })
	}
	let effectiveResume = resume
	let effectiveInput: ClaudeStepRequest["input"] = request.input
	if (request.input.type === "tool_result" && resume && request.fallbackPrompt !== undefined) {
		const resolvedCwd = await realpath(effectiveCwd).catch(() => effectiveCwd)
		const projectKey = resolvedCwd.replaceAll(/[^a-zA-Z0-9]/g, "-")
		const saved = await transcript.load({ projectKey, sessionId })
		const pendingDeferred = pendingDeferredToolUseIds(saved)
		if (pendingDeferred.size !== 1 || !pendingDeferred.has(request.input.id)) {
			// A crash mid-inline-tool leaves SessionStore without the hook_deferred_tool
			// attachment, and a multi-tool pause leaves 2+ deferred calls which Claude Code
			// 2.1.332 cannot replay cleanly via single deferred_tool_use. Restart the turn
			// cleanly; the relay injects the recovered tool_use/tool_result batch.
			effectiveResume = false
			effectiveInput = {
				type: "prompt",
				text: request.fallbackPrompt.text,
				...(request.fallbackPrompt.images === undefined
					? {}
					: { images: request.fallbackPrompt.images }),
			}
		}
	}
	// A deferred resume has no new user message. Keep stdin open for the SDK
	// to answer hook requests while Claude restores the earlier turn.
	const finished = Promise.withResolvers<void>()
	const prompt =
		effectiveInput.type === "prompt" && (effectiveInput.images?.length ?? 0) === 0
			? effectiveInput.text
			: (async function* (): AsyncGenerator<SDKUserMessage> {
					if (effectiveInput.type === "prompt") {
						yield {
							type: "user",
							session_id: sessionId,
							parent_tool_use_id: null,
							message: {
								role: "user",
								content: [
									...(effectiveInput.text.length === 0
										? []
										: [{ type: "text" as const, text: effectiveInput.text }]),
									...(effectiveInput.images ?? []).map(({ media_type, data }) => ({
										type: "image" as const,
										source: { type: "base64" as const, media_type, data },
									})),
								],
							},
						}
					}
					await finished.promise
				})()
	const configDir = await mkdtemp(join(tmpdir(), "checkfu-claude-"))
	const abortController = new AbortController()
	const abort = () => abortController.abort(signal.reason)
	signal.addEventListener("abort", abort, { once: true })
	const deferredCalls: Array<ToolCall> = []
	let refused: NativeFailureReason | undefined
	let replayed = false
	const observed = createObservedToolReporter({ relay, signal })
	const beforeTool: HookCallback = async (input) => {
		if (input.hook_event_name !== "PreToolUse") {
			refused = "claude_unknown_tool"
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
		}
		if (!input.tool_name.startsWith(toolPrefix)) {
			if (!isG2Native) {
				refused = "claude_unknown_tool"
				return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
			}
			if (input.tool_name === "WebSearch" && !nativeMode.allowWebSearch) {
				return {
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason: "WebSearch is disabled under limited session networking.",
					},
				}
			}
			if (claudeDisallowedSubagentTools.has(input.tool_name)) {
				return {
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason: `Tool ${input.tool_name} is disabled; use the Checkfu subagent tool when enabled.`,
					},
				}
			}
			if (disabledNativeTools.has(input.tool_name)) {
				return {
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason: `Tool ${input.tool_name} is disabled by agent_toolset policy.`,
					},
				}
			}
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
		}
		const call = {
			id: input.tool_use_id,
			alias: input.tool_name.slice(toolPrefix.length),
			arguments: decodeToolArguments(input.tool_input),
		}
		const supplied = effectiveInput
		if (supplied.type === "tool_result" && call.id === supplied.id) {
			// Resume only the same deferred call. The relay returns its retained result.
			if (
				!replayed &&
				call.alias === supplied.alias &&
				isDeepStrictEqual(call.arguments, supplied.arguments)
			) {
				replayed = true
				return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
			}
			refused = "claude_replay_mismatch"
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
		}
		const name = toolAliases.get(call.alias)
		if (name === undefined) {
			if (mcpMode === "live") {
				return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
			}
			refused = "claude_parallel_tool"
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
		}
		const refusal = toolArgumentRefusal(name, call.arguments)
		if (refusal !== undefined) {
			return {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: refusal,
				},
			}
		}
		if (mcpMode === "live") {
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
		}
		if (isG2Native) {
			try {
				const inline = await executeInlineCheckfuTool(
					relay,
					{ id: call.id, name, arguments: call.arguments },
					signal,
				)
				if (inline.kind === "result") {
					return {
						hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
					}
				}
			} catch {
				refused = "engine_failure"
				return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } }
			}
		}
		if (!deferredCalls.some((entry) => entry.id === call.id)) {
			deferredCalls.push(call)
		}
		return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } }
	}
	const afterTool: HookCallback = async (input) => {
		if (!isG2Native) {
			return {}
		}
		if (input.hook_event_name === "PostToolUse" && !input.tool_name.startsWith(toolPrefix)) {
			await observed.record({
				id: input.tool_use_id,
				name: input.tool_name,
				input: toObservedToolInput(input.tool_input),
				output: serializeToolOutput(input.tool_response),
				isError: false,
			})
		} else if (
			input.hook_event_name === "PostToolUseFailure" &&
			!input.tool_name.startsWith(toolPrefix)
		) {
			await observed.record({
				id: input.tool_use_id,
				name: input.tool_name,
				input: toObservedToolInput(input.tool_input),
				output: input.error,
				isError: true,
			})
		}
		return {}
	}
	try {
		signal.throwIfAborted()
		const homeDir = nativeMode?.homeDir ?? configDir
		if (isG2Native) {
			await linkHarnessSkills(join(homeDir, ".claude", "skills"), join(configDir, "skills"))
		}
		const options: Options = {
			abortController,
			cwd: effectiveCwd,
			...(effectiveResume ? { resume: sessionId } : { sessionId }),
			model,
			...(effort === undefined ? {} : { effort }),
			...(isG2Native
				? {
						systemPrompt: {
							type: "preset" as const,
							preset: "claude_code" as const,
							...(instructions === "" ? {} : { append: instructions }),
						},
						settingSources: ["user" as const, "project" as const],
						tools: { type: "preset" as const, preset: "claude_code" as const },
						disallowedTools: [
							...CLAUDE_DISALLOWED_SUBAGENT_TOOLS,
							...(nativeMode.allowWebSearch ? [] : ["WebSearch"]),
							...disabledNativeTools,
						],
						permissionMode: "bypassPermissions" as const,
						allowDangerouslySkipPermissions: true,
					}
				: {
						systemPrompt: instructions,
						verbatimPrompts: true,
						settingSources: [],
						tools: [],
						// The hook and the relay retain authority over the call. Allow the SDK to
						// import Checkfu's answer without substituting its own permission prompt.
						allowedTools: [...toolAliases.keys()].map((alias) => `${toolPrefix}${alias}`),
						permissionMode: "default" as const,
					}),
			strictMcpConfig: true,
			sessionStore: transcript,
			sessionStoreFlush: "eager",
			mcpServers:
				toolAliases.size === 0 && (!isG2Native || mcpMode === "defer")
					? {}
					: {
							checkfu: {
								type: "http",
								url: new URL("/mcp", relay.origin).href,
								headers: { Authorization: `Bearer ${relay.token}` },
								alwaysLoad: true,
								timeout: 360_000,
							},
						},
			hooks: {
				PreToolUse: [{ hooks: [beforeTool], timeout: 360 }],
				...(isG2Native
					? {
							PostToolUse: [{ hooks: [afterTool] }],
							PostToolUseFailure: [{ hooks: [afterTool] }],
						}
					: {}),
			},
			env: {
				...(isG2Native ? forwardedHarnessEnv(request.env) : {}),
				...runtimeCaEnv(),
				HOME: homeDir,
				PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
				CLAUDE_CONFIG_DIR: configDir,
				CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
				CLAUDE_CODE_MAX_RETRIES: "0",
				ANTHROPIC_BASE_URL: relay.origin,
				ANTHROPIC_AUTH_TOKEN: relay.token,
			},
		}
		const execution = query({ prompt, options })
		let result: SDKResultSuccess | undefined
		let initialized = false
		try {
			for await (const message of execution) {
				if (message.type === "system" && message.subtype === "init") {
					if (
						message.session_id !== sessionId ||
						message.claude_code_version !== claudeCodeVersion ||
						message.model !== model
					) {
						throw new NativeEngineFailure({ reason: "claude_identity_mismatch" })
					}
					initialized = true
				}
				if (message.type === "system" && message.subtype === "mirror_error") {
					throw new NativeEngineFailure({ reason: "claude_transcript_failure" })
				}
				if (message.type === "result") {
					if (message.subtype !== "success") {
						throw new NativeEngineFailure({ reason: `claude_${message.subtype}` })
					}
					result = message
					finished.resolve()
				}
			}
		} catch (error) {
			if (isNativeEngineFailure(error)) {
				throw error
			}
			if (result !== undefined) {
				throw new NativeEngineFailure({ reason: "claude_sdk_after_result" })
			}
			throw new NativeEngineFailure({
				reason:
					processFailure(error) ?? (initialized ? "claude_sdk_failure" : "claude_startup_failure"),
			})
		} finally {
			finished.resolve()
			execution.close()
		}
		signal.throwIfAborted()
		if (refused !== undefined) {
			throw new NativeEngineFailure({ reason: refused })
		}
		if (result === undefined) {
			throw new NativeEngineFailure({ reason: "claude_missing_result" })
		}
		if (result.is_error || result.session_id !== sessionId) {
			throw new NativeEngineFailure({ reason: "claude_rejected_result" })
		}
		if (effectiveInput.type === "tool_result" && !replayed) {
			throw new NativeEngineFailure({ reason: "claude_replay_missing" })
		}
		const observedTools = observed.list()
		if (result.stop_reason === "tool_deferred") {
			const deferred = result.deferred_tool_use
			const matchedDeferred =
				deferred !== undefined &&
				deferredCalls.some(
					(entry) => entry.id === deferred.id && deferred.name === `${toolPrefix}${entry.alias}`,
				)
			const resolvedCalls = deferredCalls.flatMap((entry) => {
				const name = toolAliases.get(entry.alias)
				return name === undefined ? [] : [{ id: entry.id, name, arguments: entry.arguments }]
			})
			if (
				!matchedDeferred ||
				resolvedCalls.length !== deferredCalls.length ||
				resolvedCalls.length === 0
			) {
				throw new NativeEngineFailure({ reason: "claude_deferred_mismatch" })
			}
			const [only] = resolvedCalls
			if (resolvedCalls.length === 1 && only !== undefined) {
				return {
					type: "tool_call",
					id: only.id,
					name: only.name,
					arguments: only.arguments,
					...(observedTools.length === 0 ? {} : { observedTools }),
				}
			}
			return {
				type: "tool_calls",
				calls: resolvedCalls,
				...(observedTools.length === 0 ? {} : { observedTools }),
			}
		}
		if (deferredCalls.length > 0) {
			throw new NativeEngineFailure({ reason: "claude_deferred_missing" })
		}
		return {
			type: "reply",
			text: result.result,
			...(observedTools.length === 0 ? {} : { observedTools }),
		}
	} finally {
		signal.removeEventListener("abort", abort)
		await observed.flush()
		await rm(configDir, { recursive: true, force: true })
	}
}
