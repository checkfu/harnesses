import { access, symlink } from "node:fs/promises"
import type { NativeObservedTool } from "../../src/Protocol/Native.ts"

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

const RESERVED_ENV_PREFIXES = [
	"CHECKFU_NATIVE_",
	"CHECKFU_CODEX_",
	"CHECKFU_GROK_",
	"CLAUDE_",
	"CODEX_",
	"GROK_",
	"NODE_",
	"BUN_",
	"PYTHON",
	"NPM_",
	"npm_",
] as const

const RESERVED_ENV_KEYS = new Set(["HOME", "PATH", "PWD", "OLDPWD", "SHLVL", "VIRTUAL_ENV", "_"])

/**
 * Forward only host-approved environment variable names explicitly listed in
 * `CHECKFU_NATIVE_FORWARD_ENV` (comma-separated). Defaults to an empty object
 * so ambient host credentials and runtime settings are never forwarded unless
 * explicitly allowed by the host.
 */
export const forwardedHarnessEnv = (
	source: NodeJS.ProcessEnv = process.env,
	explicitAllowlist?: ReadonlyArray<string>,
): Record<string, string> => {
	const rawNames =
		explicitAllowlist ??
		(source["CHECKFU_NATIVE_FORWARD_ENV"] ?? "")
			.split(",")
			.map((name) => name.trim())
			.filter((name) => name.length > 0)
	const forwarded: Record<string, string> = {}
	for (const key of rawNames) {
		if (!ENV_NAME_PATTERN.test(key) || RESERVED_ENV_KEYS.has(key)) {
			continue
		}
		if (RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
			continue
		}
		const value = source[key]
		if (value !== undefined) {
			forwarded[key] = value
		}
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
