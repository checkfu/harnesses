import { client, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import type {
	ContentBlock,
	LoadSessionRequest,
	LoadSessionResponse,
	McpServer,
	NewSessionRequest,
	NewSessionResponse,
	PromptRequest,
	PromptResponse,
	RequestPermissionRequest,
	StopReason,
} from "@agentclientprotocol/sdk"
import type * as Schema from "effect/Schema"
import { isNativeEngineFailure, NativeEngineFailure } from "../../src/Protocol/Native.ts"
import type { NativeFailureReason, NativeObservedTool } from "../../src/Protocol/Native.ts"
import { runAcpProcess } from "./AcpProcess.ts"
import type { AcpProcessOutcome } from "./AcpProcess.ts"
import {
	createObservedToolReporter,
	serializeToolOutput,
	toObservedToolInput,
} from "./ObservedTools.ts"

const MAX_RESPONSE_CHARACTERS = 128 * 1024

interface AcpSessionOptions {
	readonly process: Parameters<typeof runAcpProcess>[0]
	readonly mcpServers: ReadonlyArray<McpServer>
	readonly systemPrompt?: string
	readonly resumeSessionId?: string
	readonly prompt: ReadonlyArray<ContentBlock>
	readonly fallbackPrompt?: ReadonlyArray<ContentBlock>
	readonly allowTool: (request: RequestPermissionRequest) => boolean
	readonly observeNativeTools?: boolean
	readonly onObservedTool?: (tool: NativeObservedTool) => void | Promise<void>
	readonly onSessionId?: (sessionId: string) => void
}

export interface AcpSessionResult {
	readonly sessionId: string
	readonly text: string
	readonly stopReason: StopReason
	readonly observedTools: ReadonlyArray<NativeObservedTool>
}

type AcpPhase = "initialize" | "session" | "prompt"

const classifyAcpFailure = (
	phase: AcpPhase,
	error: unknown,
	outcome: AcpProcessOutcome,
): NativeEngineFailure => {
	if (isNativeEngineFailure(error)) {
		return error
	}
	if (outcome.spawnFailed) {
		return new NativeEngineFailure({ reason: "acp_spawn_failure" })
	}
	if (outcome.signalCode !== null) {
		return new NativeEngineFailure({ reason: "acp_process_killed" })
	}
	const exitedNonZero = outcome.exitCode !== null && outcome.exitCode !== 0
	const reason: NativeFailureReason =
		phase === "initialize"
			? exitedNonZero
				? "acp_initialize_exit"
				: "acp_initialize_failure"
			: phase === "session"
				? exitedNonZero
					? "acp_session_exit"
					: "acp_session_failure"
				: exitedNonZero
					? "acp_prompt_exit"
					: "acp_prompt_failure"
	return new NativeEngineFailure({ reason })
}

const isCheckfuMcpTitle = (title: string): boolean => title.startsWith("checkfu__")

export const runAcpSession = async (options: AcpSessionOptions): Promise<AcpSessionResult> => {
	const {
		process,
		mcpServers,
		prompt,
		fallbackPrompt,
		systemPrompt,
		resumeSessionId,
		allowTool,
		observeNativeTools = false,
		onObservedTool,
		onSessionId,
	} = options
	let promptingSession: string | undefined
	let text = ""
	const pendingCalls = new Map<
		string,
		{ readonly name: string; readonly input: Schema.JsonObject }
	>()
	const observed = createObservedToolReporter(
		onObservedTool === undefined ? {} : { onObserved: onObservedTool },
	)
	const app = client()
		.onRequest("session/request_permission", ({ params }) => {
			if (params.sessionId !== promptingSession) {
				return { outcome: { outcome: "cancelled" } }
			}
			const wanted = allowTool(params) ? "allow_once" : "reject_once"
			const option = params.options.find(({ kind }) => kind === wanted)
			return {
				outcome:
					option === undefined
						? { outcome: "cancelled" }
						: { outcome: "selected", optionId: option.optionId },
			}
		})
		.onNotification("session/update", ({ params }) => {
			if (params.sessionId !== promptingSession) {
				return
			}
			const { update } = params
			if (update.sessionUpdate === "tool_call") {
				text = ""
				if (observeNativeTools) {
					const callId = update.toolCallId
					const name =
						typeof update.title === "string" && update.title !== "" ? update.title : "tool"
					if (!isCheckfuMcpTitle(name)) {
						pendingCalls.set(callId, { name, input: toObservedToolInput(update.rawInput) })
					}
				}
			}
			if (
				observeNativeTools &&
				update.sessionUpdate === "tool_call_update" &&
				(update.status === "completed" || update.status === "failed")
			) {
				const callId = update.toolCallId
				const started = pendingCalls.get(callId)
				const name =
					started?.name ??
					(typeof update.title === "string" && update.title !== "" ? update.title : "tool")
				if (!isCheckfuMcpTitle(name)) {
					pendingCalls.delete(callId)
					const input = started?.input ?? toObservedToolInput(update.rawInput)
					const output = serializeToolOutput(
						update.rawOutput !== undefined ? update.rawOutput : update.content,
					)
					void observed.record({
						id: callId,
						name,
						input,
						output,
						isError: update.status === "failed",
					})
				}
			}
			if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
				text += update.content.text.slice(0, MAX_RESPONSE_CHARACTERS - text.length)
			}
		})

	let phase: AcpPhase = "initialize"
	try {
		return await runAcpProcess(
			{
				...process,
				classifyFailure: (error, outcome) => classifyAcpFailure(phase, error, outcome),
			},
			app,
			async (agent) => {
				const init = await agent.request("initialize", {
					protocolVersion: PROTOCOL_VERSION,
					clientInfo: { name: "checkfu", version: "1" },
				})
				if (init.protocolVersion !== PROTOCOL_VERSION) {
					throw new NativeEngineFailure({ reason: "acp_protocol_mismatch" })
				}
				phase = "session"
				let sessionId: string | undefined
				let resumed = false
				if (resumeSessionId !== undefined && resumeSessionId !== "") {
					try {
						await agent.request<LoadSessionResponse, LoadSessionRequest>("session/load", {
							sessionId: resumeSessionId,
							cwd: process.cwd,
							mcpServers: [...mcpServers],
						})
						sessionId = resumeSessionId
						resumed = true
					} catch {
						sessionId = undefined
					}
				}
				if (sessionId === undefined) {
					const created = await agent.request<NewSessionResponse, NewSessionRequest>(
						"session/new",
						{
							cwd: process.cwd,
							mcpServers: [...mcpServers],
							...(systemPrompt === undefined
								? {}
								: { _meta: { systemPromptOverride: systemPrompt } }),
						},
					)
					sessionId = created.sessionId
				}
				promptingSession = sessionId
				onSessionId?.(sessionId)
				phase = "prompt"
				const activePrompt = !resumed && fallbackPrompt !== undefined ? fallbackPrompt : prompt
				const { stopReason } = await agent.request<PromptResponse, PromptRequest>(
					"session/prompt",
					{
						sessionId,
						prompt: [...activePrompt],
					},
				)
				return { sessionId, text, stopReason, observedTools: observed.list() }
			},
		)
	} finally {
		await observed.flush()
	}
}
