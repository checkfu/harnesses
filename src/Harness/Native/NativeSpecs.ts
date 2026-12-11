import {
	antigravityFunctionPrefix,
	antigravityToolAliases,
	toolDeclarationsExceedBudget,
} from "../../Protocol/Native.ts"
import type {
	NativeStepRequest,
	NativeStepResult,
	NativeTool,
	VendorHarness,
	nativeToolAliases,
} from "../../Protocol/Native.ts"
import {
	ANTIGRAVITY_NATIVE_TOOL_NAMES,
	ANTIGRAVITY_WEB_SEARCH_TOOL_NAMES,
	GROK_NATIVE_TOOL_NAMES,
	GROK_WEB_SEARCH_TOOL_NAMES,
	antigravityDisabledNativeTools,
	claudeDisabledNativeTools,
	codexDisabledNativeTools,
	grokDisabledNativeTools,
} from "../../Protocol/NativeToolAllowlists.ts"
import { NATIVE_BUILTIN_WORKSPACE_TOOLS } from "./CheckfuMcp.ts"

export type NativeHarnessId = NativeStepRequest["harness"]

export interface NativeChatAllowlist {
	readonly nativeTools: ReadonlySet<string>
	readonly webSearchTools: ReadonlySet<string>
	readonly synthesizesSessionTitle: boolean
}

export interface NativeHarnessSpec {
	readonly harness: NativeHarnessId
	readonly persistentSessionKey: string
	readonly clearsRelayTranscript: boolean
	readonly nativeWorkspaceTools: ReadonlySet<string>
	readonly disabledNativeTools: (
		disabledBuiltins: ReadonlyArray<string> | undefined,
	) => ReadonlySet<string>
	readonly offeredToolNames: (
		tools: ReadonlyArray<typeof NativeTool.Type>,
		aliased: ReturnType<typeof nativeToolAliases>,
	) => ReadonlyArray<string>
	readonly readResponseSessionId: (response: NativeStepResult) => string | undefined
	readonly chatHarness?: VendorHarness
	readonly chatAllowlist?: NativeChatAllowlist
}

const WORKSPACE_TOOLS_WITH_DELETE: ReadonlySet<string> = new Set([
	...NATIVE_BUILTIN_WORKSPACE_TOOLS,
	"delete",
])

export const NATIVE_HARNESS_SPECS: Readonly<Record<NativeHarnessId, NativeHarnessSpec>> = {
	"claude-code": {
		harness: "claude-code",
		persistentSessionKey: "native-claude-session",
		clearsRelayTranscript: true,
		nativeWorkspaceTools: NATIVE_BUILTIN_WORKSPACE_TOOLS,
		disabledNativeTools: claudeDisabledNativeTools,
		offeredToolNames: (_tools, aliased) => aliased.map(({ alias }) => `mcp__checkfu__${alias}`),
		readResponseSessionId: () => undefined,
	},
	codex: {
		harness: "codex",
		persistentSessionKey: "native-codex-thread",
		clearsRelayTranscript: false,
		nativeWorkspaceTools: NATIVE_BUILTIN_WORKSPACE_TOOLS,
		disabledNativeTools: codexDisabledNativeTools,
		offeredToolNames: (_tools, aliased) => aliased.map(({ alias }) => alias),
		readResponseSessionId: (response) => response.codexThreadId,
	},
	"grok-build": {
		harness: "grok-build",
		persistentSessionKey: "native-grok-session",
		clearsRelayTranscript: false,
		nativeWorkspaceTools: WORKSPACE_TOOLS_WITH_DELETE,
		disabledNativeTools: grokDisabledNativeTools,
		offeredToolNames: (tools) => [
			"GetMcpTools",
			"CallMcpTool",
			...tools.map(({ name }) => `checkfu__${name}`),
		],
		readResponseSessionId: (response) => response.grokSessionId,
		chatHarness: "grok-build",
		chatAllowlist: {
			nativeTools: GROK_NATIVE_TOOL_NAMES,
			webSearchTools: GROK_WEB_SEARCH_TOOL_NAMES,
			synthesizesSessionTitle: true,
		},
	},
	antigravity: {
		harness: "antigravity",
		persistentSessionKey: "native-antigravity-session",
		clearsRelayTranscript: false,
		nativeWorkspaceTools: WORKSPACE_TOOLS_WITH_DELETE,
		disabledNativeTools: antigravityDisabledNativeTools,
		offeredToolNames: (tools) => [
			...antigravityToolAliases(tools).map(({ alias }) => antigravityFunctionPrefix + alias),
			...(toolDeclarationsExceedBudget(tools) ? ["call_mcp_tool", "read_resource"] : []),
		],
		readResponseSessionId: (response) => response.antigravityConversationId,
		chatHarness: "antigravity",
		chatAllowlist: {
			nativeTools: ANTIGRAVITY_NATIVE_TOOL_NAMES,
			webSearchTools: ANTIGRAVITY_WEB_SEARCH_TOOL_NAMES,
			synthesizesSessionTitle: false,
		},
	},
}

const NATIVE_HARNESS_SPEC_LIST: ReadonlyArray<NativeHarnessSpec> =
	Object.values(NATIVE_HARNESS_SPECS)

export const resolveNativeChatHarness = (
	harness: boolean | VendorHarness | undefined,
): VendorHarness | undefined => {
	if (harness === true) {
		return "grok-build"
	}
	if (harness === false || harness === undefined) {
		return undefined
	}
	return harness
}

export const resetPersistentNativeSessions = (
	kv: {
		readonly get: <Value = unknown>(key: string) => Value | undefined
		readonly delete: (key: string) => boolean
	},
	clearTranscript: (sessionId: string) => void,
): void => {
	for (const spec of NATIVE_HARNESS_SPEC_LIST) {
		if (spec.clearsRelayTranscript) {
			const session = kv.get<string>(spec.persistentSessionKey)
			if (session !== undefined) {
				clearTranscript(session)
			}
		}
		kv.delete(spec.persistentSessionKey)
	}
}

export type NativeEngineFields =
	| {
			readonly harness: "claude-code"
			readonly nativeSession: string
			readonly nativeTools?: true
			readonly workspaceDir?: string
			readonly allowWebSearch?: boolean
			readonly resumeNativeSession?: true
	  }
	| {
			readonly harness: "codex"
			readonly nativeTools?: true
			readonly workspaceDir?: string
			readonly allowWebSearch?: boolean
			readonly codexThreadId?: string
	  }
	| {
			readonly harness: "grok-build"
			readonly nativeTools?: true
			readonly workspaceDir?: string
			readonly allowWebSearch?: boolean
			readonly grokSessionId?: string
	  }
	| {
			readonly harness: "antigravity"
			readonly nativeTools?: true
			readonly workspaceDir?: string
			readonly allowWebSearch?: boolean
			readonly antigravityConversationId?: string
	  }

export const buildNativeEngine = (
	harness: NativeHarnessId,
	options: {
		readonly g2Enabled: boolean
		readonly workspaceDir: string
		readonly allowWebSearch: boolean
		readonly existingPersistentSession: string | undefined
		readonly retainedSession: () => string | undefined
	},
): NativeEngineFields => {
	const { g2Enabled, workspaceDir, allowWebSearch, existingPersistentSession, retainedSession } =
		options
	if (harness === "claude-code") {
		if (g2Enabled) {
			return {
				harness,
				nativeSession: existingPersistentSession ?? retainedSession() ?? crypto.randomUUID(),
				nativeTools: true,
				workspaceDir,
				allowWebSearch,
				...(existingPersistentSession !== undefined ? { resumeNativeSession: true as const } : {}),
			}
		}
		return {
			harness,
			nativeSession: retainedSession() ?? crypto.randomUUID(),
		}
	}
	if (!g2Enabled) {
		return { harness }
	}
	const base = {
		nativeTools: true as const,
		workspaceDir,
		allowWebSearch,
	}
	switch (harness) {
		case "codex":
			return {
				harness,
				...base,
				...(existingPersistentSession === undefined
					? {}
					: { codexThreadId: existingPersistentSession }),
			}
		case "grok-build":
			return {
				harness,
				...base,
				...(existingPersistentSession === undefined
					? {}
					: { grokSessionId: existingPersistentSession }),
			}
		case "antigravity":
			return {
				harness,
				...base,
				...(existingPersistentSession === undefined
					? {}
					: { antigravityConversationId: existingPersistentSession }),
			}
	}
}
