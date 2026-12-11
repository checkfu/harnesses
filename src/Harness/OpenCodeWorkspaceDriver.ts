import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Stream from "effect/Stream"
import type {
	HarnessWorkspaceNative,
	HarnessWorkspaceNativeFs,
	HarnessWorkspaceNativeShell,
} from "../Workspace/Host.ts"

class OpenCodeEnvNotFound extends Data.TaggedError("Environment.NotFound")<{
	readonly path: string
}> {}

class OpenCodeEnvWrongKind extends Data.TaggedError("Environment.WrongKind")<{
	readonly path: string
	readonly actual: "file" | "directory" | "symlink" | "other"
}> {}

class OpenCodeEnvFailed extends Data.TaggedError("Environment.Failed")<{
	readonly path: string
	readonly cause: unknown
}> {}

const isNotFound = (cause: unknown): cause is OpenCodeEnvNotFound =>
	Predicate.isTagged(cause, "Environment.NotFound")
const isWrongKind = (cause: unknown): cause is OpenCodeEnvWrongKind =>
	Predicate.isTagged(cause, "Environment.WrongKind")
const isFailed = (cause: unknown): cause is OpenCodeEnvFailed =>
	Predicate.isTagged(cause, "Environment.Failed")

interface OpenCodeFileInfo {
	readonly type: "file" | "directory" | "symlink" | "other"
	readonly size: number
	readonly mtimeMs: number
}

interface OpenCodeDirEntry {
	readonly name: string
	readonly type: "file" | "directory" | "symlink" | "other"
}

interface OpenCodeFilesDriver {
	readonly read: (
		path: string,
		range?: { readonly offset: number; readonly length: number },
	) => Effect.Effect<
		{ readonly info: OpenCodeFileInfo; readonly bytes: Uint8Array },
		OpenCodeEnvNotFound | OpenCodeEnvWrongKind | OpenCodeEnvFailed
	>
	readonly write: (path: string, bytes: Uint8Array) => Effect.Effect<void, OpenCodeEnvFailed>
	readonly stat: (
		path: string,
	) => Effect.Effect<OpenCodeFileInfo, OpenCodeEnvNotFound | OpenCodeEnvFailed>
	readonly list: (
		path: string,
	) => Effect.Effect<
		ReadonlyArray<OpenCodeDirEntry>,
		OpenCodeEnvNotFound | OpenCodeEnvWrongKind | OpenCodeEnvFailed
	>
	readonly remove: (path: string) => Effect.Effect<void, OpenCodeEnvFailed>
	readonly move: (
		from: string,
		to: string,
	) => Effect.Effect<void, OpenCodeEnvNotFound | OpenCodeEnvFailed>
	readonly mkdir: (path: string) => Effect.Effect<void, OpenCodeEnvFailed>
	readonly append: (path: string, bytes: Uint8Array) => Effect.Effect<void, OpenCodeEnvFailed>
}

interface OpenCodeSpawnCommand {
	readonly command: string
	readonly args?: ReadonlyArray<string>
	readonly cwd?: string
	readonly env?: Readonly<Record<string, string | undefined>>
	readonly stdin?: string
	readonly timeoutMs?: number
}

interface OpenCodeSpawnHandle {
	readonly exitCode: Effect.Effect<number, OpenCodeEnvFailed>
	readonly stdout: Stream.Stream<Uint8Array, OpenCodeEnvFailed>
	readonly stderr: Stream.Stream<Uint8Array, OpenCodeEnvFailed>
}

export interface OpenCodeEnvironmentDriver {
	readonly spawner: {
		readonly spawn: (
			cmd: OpenCodeSpawnCommand,
		) => Effect.Effect<OpenCodeSpawnHandle, OpenCodeEnvFailed>
	}
	readonly overrides?: OpenCodeFilesDriver
	readonly options?: {
		readonly home?: string
		readonly shell?: string
	}
}

export interface OpenCodeWorkspaceDriver {
	readonly create: (input: {
		readonly workspaceID: string
	}) => Effect.Effect<{ readonly binding: Readonly<Record<string, string>> }, OpenCodeEnvFailed>
	readonly connect: (input: {
		readonly workspaceID: string
		readonly binding: Readonly<Record<string, string>>
	}) => Effect.Effect<OpenCodeEnvironmentDriver, OpenCodeEnvFailed>
	readonly suspendForIdle: (input: {
		readonly workspaceID: string
		readonly binding: Readonly<Record<string, string>>
	}) => Effect.Effect<void, OpenCodeEnvFailed>
	readonly destroy: (input: {
		readonly workspaceID: string
		readonly binding: Readonly<Record<string, string>> | null
	}) => Effect.Effect<void, OpenCodeEnvFailed>
}

const encoder = new TextEncoder()

const normalizeFsPath = (raw: string, root: string): string => {
	const trimmed = raw.trim()
	if (trimmed === "" || trimmed === "." || trimmed === root) {
		return ""
	}
	const normalizedRoot = root.endsWith("/") ? root : `${root}/`
	const withoutRoot = trimmed.startsWith(normalizedRoot)
		? trimmed.slice(normalizedRoot.length)
		: trimmed.startsWith("/")
			? trimmed.slice(1)
			: trimmed
	return withoutRoot.replace(/\/+$/u, "")
}

const isMissingFsError = (error: unknown): boolean => {
	if (error instanceof Error) {
		const code = "code" in error ? error.code : undefined
		if (code === "ENOENT") {
			return true
		}
		const msg = error.message.toLowerCase()
		return msg.includes("enoent") || msg.includes("not found") || msg.includes("does not exist")
	}
	return false
}

const createFilesDriver = (fs: HarnessWorkspaceNativeFs, root: string): OpenCodeFilesDriver => ({
	stat: (path) =>
		Effect.tryPromise({
			try: async () => {
				const stat = await fs.stat(normalizeFsPath(path, root))
				if (stat === undefined) {
					throw new OpenCodeEnvNotFound({ path })
				}
				return { type: stat.type, size: stat.size ?? 0, mtimeMs: 0 }
			},
			catch: (cause) => (isNotFound(cause) ? cause : new OpenCodeEnvFailed({ path, cause })),
		}),
	read: (path, range) =>
		Effect.tryPromise({
			try: async () => {
				const normalized = normalizeFsPath(path, root)
				const stat = await fs.stat(normalized)
				if (stat === undefined) {
					throw new OpenCodeEnvNotFound({ path })
				}
				if (stat.type !== "file") {
					throw new OpenCodeEnvWrongKind({ path, actual: stat.type })
				}
				const raw = await fs.readBytes(normalized)
				const bytes =
					range === undefined
						? raw
						: raw.subarray(range.offset, Math.min(raw.byteLength, range.offset + range.length))
				return {
					info: { type: "file" as const, size: raw.byteLength, mtimeMs: 0 },
					bytes,
				}
			},
			catch: (cause) => {
				if (isNotFound(cause) || isWrongKind(cause)) {
					return cause
				}
				return isMissingFsError(cause)
					? new OpenCodeEnvNotFound({ path })
					: new OpenCodeEnvFailed({ path, cause })
			},
		}),
	write: (path, bytes) =>
		Effect.tryPromise({
			try: () => fs.writeBytes(normalizeFsPath(path, root), bytes),
			catch: (cause) => new OpenCodeEnvFailed({ path, cause }),
		}),
	list: (path) =>
		Effect.tryPromise({
			try: async () => {
				const normalized = normalizeFsPath(path, root)
				if (normalized !== "") {
					const stat = await fs.stat(normalized)
					if (stat === undefined) {
						throw new OpenCodeEnvNotFound({ path })
					}
					if (stat.type !== "directory") {
						throw new OpenCodeEnvWrongKind({ path, actual: stat.type })
					}
				}
				const entries = await fs.listDir(normalized)
				return entries.map((entry) => ({ name: entry.name, type: entry.type }))
			},
			catch: (cause) => {
				if (isNotFound(cause) || isWrongKind(cause)) {
					return cause
				}
				return isMissingFsError(cause)
					? new OpenCodeEnvNotFound({ path })
					: new OpenCodeEnvFailed({ path, cause })
			},
		}),
	remove: (path) =>
		Effect.tryPromise({
			try: () => fs.deleteFile(normalizeFsPath(path, root)),
			catch: (cause) => new OpenCodeEnvFailed({ path, cause }),
		}),
	move: (from, to) =>
		Effect.tryPromise({
			try: async () => {
				const source = normalizeFsPath(from, root)
				const stat = await fs.stat(source)
				if (stat === undefined) {
					throw new OpenCodeEnvNotFound({ path: from })
				}
				const data = await fs.readBytes(source)
				await fs.writeBytes(normalizeFsPath(to, root), data)
				await fs.deleteFile(source)
			},
			catch: (cause) => (isNotFound(cause) ? cause : new OpenCodeEnvFailed({ path: from, cause })),
		}),
	mkdir: () => Effect.void,
	append: (path, bytes) =>
		Effect.tryPromise({
			try: async () => {
				const normalized = normalizeFsPath(path, root)
				const existingStat = await fs.stat(normalized)
				const prior =
					existingStat !== undefined && existingStat.type === "file"
						? await fs.readBytes(normalized)
						: new Uint8Array(0)
				const merged = new Uint8Array(prior.byteLength + bytes.byteLength)
				merged.set(prior, 0)
				merged.set(bytes, prior.byteLength)
				await fs.writeBytes(normalized, merged)
			},
			catch: (cause) => new OpenCodeEnvFailed({ path, cause }),
		}),
})

const shellQuote = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`

const formatCommandLine = (cmd: OpenCodeSpawnCommand): string => {
	if (cmd.args === undefined || cmd.args.length === 0) {
		return cmd.command
	}
	if (
		(cmd.command === "/bin/sh" || cmd.command === "sh" || cmd.command === "bash") &&
		cmd.args[0] === "-c" &&
		cmd.args[1] !== undefined
	) {
		return cmd.args[1]
	}
	return [cmd.command, ...cmd.args.map(shellQuote)].join(" ")
}

const createSpawner = (
	shell: HarnessWorkspaceNativeShell | undefined,
	defaultCwd: string,
): OpenCodeEnvironmentDriver["spawner"] => ({
	spawn: (cmd) =>
		Effect.tryPromise({
			try: async () => {
				if (shell === undefined) {
					throw new OpenCodeEnvFailed({
						path: cmd.cwd ?? defaultCwd,
						cause: new Error("Shell execution is unavailable in this workspace."),
					})
				}
				const defaultTimeout = shell.defaultTimeoutMs ?? 120_000
				const maxTimeout = shell.maxTimeoutMs ?? 600_000
				const timeoutMs = Math.max(1000, Math.min(cmd.timeoutMs ?? defaultTimeout, maxTimeout))
				const env: Record<string, string> = {}
				if (cmd.env !== undefined) {
					for (const [key, value] of Object.entries(cmd.env)) {
						if (value !== undefined) {
							env[key] = value
						}
					}
				}
				const result = await shell.exec({
					command: formatCommandLine(cmd),
					cwd: cmd.cwd ?? defaultCwd,
					timeoutMs,
					...(Object.keys(env).length === 0 ? {} : { env }),
					...(cmd.stdin === undefined ? {} : { stdin: cmd.stdin }),
				})
				const exit = result.exitCode ?? (result.timedOut ? 124 : 1)
				return {
					exitCode: Effect.succeed(exit),
					stdout:
						result.stdout === "" ? Stream.empty : Stream.succeed(encoder.encode(result.stdout)),
					stderr:
						result.stderr === "" ? Stream.empty : Stream.succeed(encoder.encode(result.stderr)),
				}
			},
			catch: (cause) =>
				isFailed(cause) ? cause : new OpenCodeEnvFailed({ path: cmd.cwd ?? defaultCwd, cause }),
		}),
})

/**
 * Builds an OpenCode `EnvironmentDriver`-compatible adapter backed directly by Checkfu's
 * Workspace DO (`native.fs`) and SandboxMachine (`native.shell`).
 */
export const createCheckfuOpenCodeEnvironmentDriver = (
	native: HarnessWorkspaceNative,
): OpenCodeEnvironmentDriver => {
	const root = native.fs?.root ?? native.cwd ?? "/workspace"
	return {
		spawner: createSpawner(native.shell, native.cwd ?? root),
		...(native.fs === undefined ? {} : { overrides: createFilesDriver(native.fs, root) }),
		options: { home: root, shell: "/bin/sh" },
	}
}

/**
 * Builds an OpenCode `WorkspaceDriver`-compatible adapter for `@opencode/sdk/workerd/effect`
 * `workspaceProviders`. Lifecycle (provisioning, snapshotting, idle suspension) remains owned
 * by Checkfu's Workspace DO and SandboxMachine.
 */
export const createCheckfuOpenCodeWorkspaceDriver = (
	native: HarnessWorkspaceNative,
): OpenCodeWorkspaceDriver => {
	const driver = createCheckfuOpenCodeEnvironmentDriver(native)
	const root = native.fs?.root ?? native.cwd ?? "/workspace"
	return {
		create: ({ workspaceID }) =>
			Effect.succeed({
				binding: {
					provider: "checkfu",
					workspaceID,
					root,
				},
			}),
		connect: () => Effect.succeed(driver),
		suspendForIdle: () => Effect.void,
		destroy: () => Effect.void,
	}
}
