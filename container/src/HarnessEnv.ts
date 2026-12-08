import { access, symlink } from "node:fs/promises"
import type { NativeObservedTool } from "../../src/Protocol/Native.ts"

const BLOCKED_ENV_PREFIXES = [
	"CHECKFU_NATIVE_",
	"CHECKFU_CODEX_",
	"CHECKFU_GROK_",
	"ANTHROPIC_",
	"OPENAI_",
	"DEEPSEEK_",
	"OPENROUTER_",
	"CLAUDE_",
	"CODEX_",
	"GROK_",
	"NODE_",
	"BUN_",
	"PYTHON",
	"NPM_",
	"npm_",
] as const

const BLOCKED_ENV_KEYS = new Set(["HOME", "PATH", "PWD", "OLDPWD", "SHLVL", "VIRTUAL_ENV", "_"])

/**
 * Forward safe container environment variables (git identity and user-configured
 * vault credential placeholders) into child harness processes while stripping
 * internal control tokens, provider credentials, and runtime knobs.
 */
export const forwardedHarnessEnv = (
	source: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
	const forwarded: Record<string, string> = {}
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined || BLOCKED_ENV_KEYS.has(key)) {
			continue
		}
		if (BLOCKED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
			continue
		}
		forwarded[key] = value
	}
	return forwarded
}

/**
 * Symlink a harness skills directory into a harness-specific config home
 * (e.g. CLAUDE_CONFIG_DIR/skills, CODEX_HOME/skills, GROK_HOME/skills) when present.
 */
export const linkHarnessSkills = async (sourceDir: string, targetDir: string): Promise<void> => {
	if (sourceDir === targetDir) {
		return
	}
	try {
		await access(sourceDir)
	} catch {
		return
	}
	try {
		await symlink(sourceDir, targetDir, "dir")
	} catch {
		// Ignore EEXIST or non-writable parent.
	}
}

const OBSERVED_TOOL_TIMEOUT_MS = 2_000

/**
 * Best-effort immediate reporting of completed native tools to the Checkfu relay
 * so observed tool events survive mid-step budget stops, deferred MCP pauses,
 * provider failures, and interrupts.
 */
export const reportObservedTool = async (
	relayOrigin: string,
	relayToken: string,
	tool: NativeObservedTool,
	signal?: AbortSignal,
): Promise<void> => {
	try {
		const timeout = AbortSignal.timeout(OBSERVED_TOOL_TIMEOUT_MS)
		const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
		await fetch(new URL("/observed-tool", relayOrigin), {
			method: "POST",
			headers: {
				authorization: `Bearer ${relayToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(tool),
			redirect: "error",
			signal: combined,
		})
	} catch {
		// Best-effort reporting; the final step response also carries observedTools.
	}
}
