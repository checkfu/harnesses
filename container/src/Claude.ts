import { isNativeEngineFailure, NativeEngineFailure } from "../../src/Protocol/Native.ts"
import type { NativeFailureReason } from "../../src/Protocol/Native.ts"
import { query } from "@anthropic-ai/claude-agent-sdk"
import type {
	HookCallback,
	Options,
	SDKResultSuccess,
	SDKUserMessage,
	SessionStore,
} from "@anthropic-ai/claude-agent-sdk"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type { AgentEffort } from "../../src/Protocol/ModelEffort.ts"
import type { HarnessImage } from "../../src/Protocol/ImageInput.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { toolArgumentRefusal } from "./ToolArguments.ts"

const claudeCodeVersion = "2.1.332"
const toolPrefix = "mcp__checkfu__"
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
	readonly toolAliases: ReadonlyMap<string, string>
	readonly transcript: SessionStore
	readonly signal: AbortSignal
}

interface ToolCall {
	readonly id: string
	readonly alias: string
	readonly arguments: Schema.JsonObject
}

export type ClaudeStepResult =
	| { readonly type: "reply"; readonly text: string }
	| {
			readonly type: "tool_call"
			readonly id: string
			readonly name: string
			readonly arguments: Schema.JsonObject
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
	} = request
	signal.throwIfAborted()
	// A deferred resume has no new user message. Keep stdin open for the SDK
	// to answer hook requests while Claude restores the earlier turn.
	const finished = Promise.withResolvers<void>()
	const input = request.input
	const prompt =
		input.type === "prompt" && (input.images?.length ?? 0) === 0
			? input.text
			: (async function* (): AsyncGenerator<SDKUserMessage> {
					if (input.type === "prompt") {
						yield {
							type: "user",
							session_id: sessionId,
							parent_tool_use_id: null,
							message: {
								role: "user",
								content: [
									...(input.text.length === 0 ? [] : [{ type: "text" as const, text: input.text }]),
									...(input.images ?? []).map(({ media_type, data }) => ({
										type: "image" as const,
										source: { type: "base64" as const, media_type, data },
									})),
								],
							},
						}
					}
					await finished.promise
				})()
	if (request.input.type === "tool_result" && !resume) {
		throw new NativeEngineFailure({ reason: "claude_replay_missing" })
	}
	const configDir = await mkdtemp(join(tmpdir(), "checkfu-claude-"))
	const abortController = new AbortController()
	const abort = () => abortController.abort(signal.reason)
	signal.addEventListener("abort", abort, { once: true })
	let called: ToolCall | undefined
	let refused: NativeFailureReason | undefined
	let replayed = false
	const beforeTool: HookCallback = async (input) => {
		if (input.hook_event_name !== "PreToolUse" || !input.tool_name.startsWith(toolPrefix)) {
			refused = "claude_unknown_tool"
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
		}
		const call = {
			id: input.tool_use_id,
			alias: input.tool_name.slice(toolPrefix.length),
			arguments: decodeToolArguments(input.tool_input),
		}
		const supplied = request.input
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
		if (name === undefined || called !== undefined) {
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
		called = call
		return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } }
	}
	try {
		signal.throwIfAborted()
		const options: Options = {
			abortController,
			cwd,
			...(resume ? { resume: sessionId } : { sessionId }),
			model,
			...(effort === undefined ? {} : { effort }),
			systemPrompt: instructions,
			verbatimPrompts: true,
			settingSources: [],
			tools: [],
			// The hook and the relay retain authority over the call. Allow the SDK to
			// import Checkfu's answer without substituting its own permission prompt.
			allowedTools: [...toolAliases.keys()].map((alias) => `${toolPrefix}${alias}`),
			strictMcpConfig: true,
			permissionMode: "default",
			sessionStore: transcript,
			sessionStoreFlush: "eager",
			mcpServers:
				toolAliases.size === 0
					? {}
					: {
							checkfu: {
								type: "http",
								url: new URL("/mcp", relay.origin).href,
								headers: { Authorization: `Bearer ${relay.token}` },
								alwaysLoad: true,
							},
						},
			hooks: { PreToolUse: [{ hooks: [beforeTool] }] },
			env: {
				HOME: configDir,
				PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
				CLAUDE_CONFIG_DIR: configDir,
				CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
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
		if (request.input.type === "tool_result" && !replayed) {
			throw new NativeEngineFailure({ reason: "claude_replay_missing" })
		}
		if (result.stop_reason === "tool_deferred") {
			const deferred = result.deferred_tool_use
			const name = called === undefined ? undefined : toolAliases.get(called.alias)
			if (
				deferred === undefined ||
				called === undefined ||
				deferred.id !== called.id ||
				deferred.name !== `${toolPrefix}${called.alias}` ||
				name === undefined
			) {
				throw new NativeEngineFailure({ reason: "claude_deferred_mismatch" })
			}
			return { type: "tool_call", id: called.id, name, arguments: called.arguments }
		}
		if (called !== undefined) {
			throw new NativeEngineFailure({ reason: "claude_deferred_missing" })
		}
		return { type: "reply", text: result.result }
	} finally {
		signal.removeEventListener("abort", abort)
		await rm(configDir, { recursive: true, force: true })
	}
}
