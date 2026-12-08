import type { ToolResultFile } from "./ToolResultFiles.ts"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "./Tools.ts"

export interface HarnessWorkspaceNativeFsEntry {
	readonly name: string
	readonly type: "file" | "directory" | "other"
	readonly size?: number
	readonly version?: string
}

export interface HarnessWorkspaceNativeFsStat {
	readonly type: "file" | "directory" | "symlink" | "other"
	readonly size?: number
	readonly version?: string
}

export interface HarnessWorkspaceNativeFs {
	readonly root?: string
	readonly stat: (
		path: string,
		signal?: AbortSignal,
	) => Promise<HarnessWorkspaceNativeFsStat | undefined>
	readonly lstat?: (
		path: string,
		signal?: AbortSignal,
	) => Promise<HarnessWorkspaceNativeFsStat | undefined>
	readonly readBytes: (path: string, signal?: AbortSignal) => Promise<Uint8Array>
	readonly writeBytes: (path: string, content: Uint8Array, signal?: AbortSignal) => Promise<void>
	readonly deleteFile: (path: string, signal?: AbortSignal) => Promise<void>
	readonly listDir: (
		path: string,
		signal?: AbortSignal,
	) => Promise<ReadonlyArray<HarnessWorkspaceNativeFsEntry>>
}

export interface HarnessWorkspaceNativeShellResult {
	readonly exitCode: number | null
	readonly stdout: string
	readonly stderr: string
	readonly timedOut?: boolean
	readonly aborted?: boolean
}

export interface HarnessWorkspaceNativeShell {
	readonly defaultTimeoutMs?: number
	readonly maxTimeoutMs?: number
	readonly exec: (request: {
		readonly command: string
		readonly cwd: string
		readonly timeoutMs: number
		readonly env?: Readonly<Record<string, string>>
		readonly stdin?: string
		readonly signal?: AbortSignal
	}) => Promise<HarnessWorkspaceNativeShellResult>
}

export interface HarnessWorkspaceNativeSkill {
	readonly name: string
	readonly description: string
	readonly whenToUse?: string
	readonly path?: string
	readonly content?: string
}

export interface HarnessWorkspaceNativeSkills {
	readonly list: (signal?: AbortSignal) => Promise<ReadonlyArray<HarnessWorkspaceNativeSkill>>
	readonly get: (
		name: string,
		signal?: AbortSignal,
	) => Promise<HarnessWorkspaceNativeSkill | undefined>
}

export interface HarnessWorkspaceNativeWeb {
	readonly fetch?: (
		request: { readonly url: string },
		signal?: AbortSignal,
	) => Promise<{
		readonly url: string
		readonly statusCode: number
		readonly contentType?: string
		readonly body: string
		readonly truncated?: boolean
	}>
	readonly search?: (
		request: { readonly query: string; readonly maxResults?: number },
		signal?: AbortSignal,
	) => Promise<{
		readonly content?: string
		readonly sources: ReadonlyArray<{
			readonly url: string
			readonly title?: string
			readonly snippet?: string
			readonly summary?: string
			readonly publishedAt?: string
		}>
	}>
}

/** Optional direct capability seams for G1 DO native harnesses (DeepSeek, OpenCode). */
export interface HarnessWorkspaceNative {
	readonly cwd?: string
	readonly fs?: HarnessWorkspaceNativeFs
	readonly shell?: HarnessWorkspaceNativeShell
	readonly skills?: HarnessWorkspaceNativeSkills
	readonly web?: HarnessWorkspaceNativeWeb
}

export interface HarnessWorkspace {
	readonly declarations: () => Promise<ReadonlyArray<WorkspaceTool>>
	readonly enter: (turn: number) => Promise<boolean>
	readonly call: (
		turn: number,
		call: WorkspaceToolCall,
		taskId: number,
		signal?: AbortSignal,
	) => Promise<WorkspaceToolResult>
	readonly saveToolResultFiles: (
		turn: number,
		files: ReadonlyArray<ToolResultFile>,
		taskId: number,
		signal?: AbortSignal,
	) => Promise<boolean>
	readonly native?: HarnessWorkspaceNative
}
