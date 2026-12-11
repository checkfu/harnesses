import { join } from "node:path"
import { runClaudeStep } from "./Claude.ts"
import { runCodexStep } from "./Codex.ts"
import { runAntigravityStep } from "./Antigravity.ts"
import { runGrokStep } from "./Grok.ts"
import {
	NativeEngineFailure,
	NATIVE_STEP_RECEIPT_HEADER,
	nativeToolAliases,
} from "../../src/Protocol/Native.ts"
import type { NativeStepRequest, NativeStepResult } from "../../src/Protocol/Native.ts"
import {
	NATIVE_CONTROL_TOKEN_ENV,
	NATIVE_HARNESS_PORT,
	NATIVE_RELAY_ORIGIN,
} from "../../src/Protocol/NativeControl.ts"
import { fetchIdempotentCallback } from "./RelayRetry.ts"
import { createNativeStepServer } from "./StepServer.ts"
import { remoteTranscript } from "./Transcript.ts"

const controlToken = process.env[NATIVE_CONTROL_TOKEN_ENV]
if (controlToken === undefined || controlToken.length === 0) {
	throw new Error("The Checkfu engine needs a control token.")
}
const nativeStateDir = (workspaceDir: string, subdir: string): string => {
	const root =
		process.env["CHECKFU_NATIVE_STATE_DIR"] ?? join(workspaceDir, "..", ".checkfu-native-state")
	return join(root, subdir)
}
const runStep = (
	step: NativeStepRequest,
	signal: AbortSignal,
	lazyAntigravity = false,
): Promise<NativeStepResult> => {
	const relay = { origin: NATIVE_RELAY_ORIGIN, token: step.relayToken }
	const workspaceDir = step.workspaceDir ?? "/workspace"
	const disabledBuiltins =
		step.disabledBuiltins === undefined ? {} : { disabledBuiltins: step.disabledBuiltins }
	if (step.harness === "codex") {
		return runCodexStep({
			...step,
			relay,
			signal,
			...(step.nativeTools === true
				? {
						nativeMode: {
							workspaceDir,
							allowWebSearch: step.allowWebSearch === true,
							codexHome: nativeStateDir(workspaceDir, "codex"),
							...disabledBuiltins,
							...(step.codexThreadId === undefined ? {} : { threadId: step.codexThreadId }),
						},
					}
				: {}),
		})
	}
	if (step.harness === "antigravity") {
		return runAntigravityStep(
			{
				...step,
				python: "/opt/checkfu-antigravity/bin/python",
				lazyTools: lazyAntigravity,
				modelUrl: new URL(`/model/${encodeURIComponent(step.relayToken)}/v1`, relay.origin),
				...(step.nativeTools === true
					? {
							nativeMode: {
								workspaceDir,
								allowWebSearch: step.allowWebSearch === true,
								stateDir: nativeStateDir(workspaceDir, "antigravity"),
								skillsPaths: ["/mnt/skills"],
								observedToolRelay: relay,
								...disabledBuiltins,
								...(step.antigravityConversationId === undefined
									? {}
									: { conversationId: step.antigravityConversationId }),
							},
						}
					: {}),
			},
			signal,
		)
	}
	if (step.harness === "grok-build") {
		return runGrokStep(
			{
				...step,
				executable: "/opt/checkfu-grok/grok",
				relay: { baseUrl: new URL("/v1", relay.origin), token: relay.token },
				...(step.nativeTools === true
					? {
							nativeMode: {
								workspaceDir,
								allowWebSearch: step.allowWebSearch === true,
								homeDir: nativeStateDir(workspaceDir, "grok"),
								...disabledBuiltins,
								...(step.grokSessionId === undefined ? {} : { sessionId: step.grokSessionId }),
							},
						}
					: {}),
			},
			signal,
		)
	}
	if (step.harness !== "claude-code") {
		throw new NativeEngineFailure({ reason: "invalid_step" })
	}
	const tools = nativeToolAliases(step.tools)
	const homeDir = process.env["HOME"]
	const common = {
		cwd: step.workspaceDir ?? process.cwd(),
		model: step.model,
		...(step.effort === undefined ? {} : { effort: step.effort }),
		instructions: step.instructions,
		sessionId: step.nativeSession,
		relay,
		toolAliases: new Map(tools.map(({ alias, name }) => [alias, name])),
		transcript: remoteTranscript(relay.origin, relay.token, signal),
		signal,
		...(step.env === undefined ? {} : { env: step.env }),
		...(step.nativeTools === true
			? {
					nativeMode: {
						workspaceDir,
						allowWebSearch: step.allowWebSearch === true,
						mcpMode: "defer" as const,
						...(homeDir === undefined || homeDir === "" ? {} : { homeDir }),
						...disabledBuiltins,
					},
				}
			: {}),
	}
	const result = step.results.at(-1)
	if (result === undefined) {
		return runClaudeStep({
			...common,
			resume: step.resumeNativeSession === true,
			input: {
				type: "prompt",
				text: step.input,
				...(step.images === undefined ? {} : { images: step.images }),
			},
		})
	}
	const alias = tools.find(({ name }) => name === result.name)?.alias
	if (alias === undefined) {
		throw new Error("The tool result does not belong to the admitted catalog.")
	}
	return runClaudeStep({
		...common,
		resume: true,
		fallbackPrompt: {
			text: step.input,
			...(step.images === undefined ? {} : { images: step.images }),
		},
		input: {
			type: "tool_result",
			id: result.id,
			alias,
			arguments: result.arguments,
		},
	})
}

createNativeStepServer(controlToken, runStep, async (step, body, token, signal) => {
	const receipt = await fetchIdempotentCallback(
		new URL("/step-receipt", NATIVE_RELAY_ORIGIN),
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${step.relayToken}`,
				"content-type": "application/json",
				[NATIVE_STEP_RECEIPT_HEADER]: token,
			},
			body,
			redirect: "error",
		},
		signal,
	)
	await receipt.body?.cancel().catch(() => undefined)
	if (receipt.status !== 204) {
		throw new NativeEngineFailure({ reason: "engine_failure" })
	}
}).listen(NATIVE_HARNESS_PORT, "0.0.0.0")
