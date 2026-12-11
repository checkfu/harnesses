import { access, symlink } from "node:fs/promises"
import type { NativeObservedTool } from "../../src/Protocol/Native.ts"
import { isTransientCallbackStatus, retryTransientCallback } from "./RelayRetry.ts"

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
	"DYLD_",
] as const

const RESERVED_ENV_KEYS = new Set([
	"HOME",
	"PATH",
	"PWD",
	"OLDPWD",
	"SHLVL",
	"VIRTUAL_ENV",
	"_",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"BASH_ENV",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_AUTH_TOKEN",
	"SSL_CERT_FILE",
	"REQUESTS_CA_BUNDLE",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"http_proxy",
	"https_proxy",
	"NO_PROXY",
	"no_proxy",
])

const RUNTIME_CA_ENV_KEYS = [
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"REQUESTS_CA_BUNDLE",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"http_proxy",
	"https_proxy",
	"NO_PROXY",
	"no_proxy",
	"NODE_USE_ENV_PROXY",
] as const

/**
 * Propagate container-configured CA bundle paths (e.g. Cloudflare egress proxy CA)
 * from the daemon environment so Node and Python tools inside the sandbox trust
 * intercepted HTTPS egress without allowing step.env to override them.
 */
export const runtimeCaEnv = (source: NodeJS.ProcessEnv = process.env): Record<string, string> => {
	const caEnv: Record<string, string> = {}
	for (const key of RUNTIME_CA_ENV_KEYS) {
		const value = source[key]
		if (value !== undefined && value !== "") {
			caEnv[key] = value
		}
	}
	return caEnv
}

/**
 * Build the per-step workspace environment strictly from the authenticated step
 * request payload (`step.env`), rejecting invalid or reserved runtime/harness
 * keys. Never reads ambient `process.env`, so additions, updates, and revocations
 * take effect immediately across consecutive turns on a warm container.
 */
export const forwardedHarnessEnv = (
	stepEnv?: Readonly<Record<string, string>>,
): Record<string, string> => {
	if (stepEnv === undefined) {
		return {}
	}
	const forwarded: Record<string, string> = {}
	for (const [key, value] of Object.entries(stepEnv)) {
		if (!ENV_NAME_PATTERN.test(key) || RESERVED_ENV_KEYS.has(key)) {
			continue
		}
		if (RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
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
		const url = new URL("/observed-tool", relayOrigin)
		const body = JSON.stringify(tool)
		const response = await retryTransientCallback(
			() => {
				const timeout = AbortSignal.timeout(OBSERVED_TOOL_TIMEOUT_MS)
				const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
				return fetch(url, {
					method: "POST",
					headers: {
						authorization: `Bearer ${relayToken}`,
						"content-type": "application/json",
					},
					body,
					redirect: "error",
					signal: combined,
				})
			},
			{
				...(signal === undefined ? {} : { signal }),
				isTransientResult: (res) => isTransientCallbackStatus(res.status),
				onRetryResult: async (res) => {
					await res.body?.cancel().catch(() => undefined)
				},
			},
		)
		await response.body?.cancel().catch(() => undefined)
	} catch {
		// Best-effort reporting; the final step response also carries observedTools.
	}
}
