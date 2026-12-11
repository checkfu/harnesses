import * as Schema from "effect/Schema"
import type { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { builtinPermission } from "../Protocol/BuiltinTools.ts"
import type {
	HarnessWorkspaceNative,
	HarnessWorkspaceNativeFs,
	HarnessWorkspaceNativeSkill,
} from "../Workspace/Host.ts"

const decoder = new TextDecoder()
const encoder = new TextEncoder()

const MAX_READ_LINES = 2000
const MAX_LINE_CHARS = 2000
const MAX_SEARCH_RESULTS = 200
const MAX_GREP_FILE_BYTES = 512 * 1024
const SKIPPED_DIRS = new Set([".git", "node_modules", ".wrangler", ".alchemy"])

/** Workerd-safe OpenCode native built-in tools retained when native mode is active. */
export const OPENCODE_RETAINED_BUILTIN_TOOLS = new Set(["todowrite", "skill"])

const OPENCODE_NATIVE_TO_BUILTIN: ReadonlyMap<string, string> = new Map([
	["read", "read"],
	["write", "write"],
	["edit", "edit"],
	["patch", "edit"],
	["glob", "find"],
	["grep", "grep"],
	["shell", "bash"],
])

const OPENCODE_NATIVE_TO_CHECKFU_TOOLS: ReadonlyMap<string, ReadonlyArray<string>> = new Map(
	Object.entries({
		read: ["read"],
		write: ["write"],
		edit: ["edit"],
		patch: ["patch", "apply_patch", "edit"],
		glob: ["glob", "find"],
		grep: ["grep"],
		shell: ["shell", "bash"],
		webfetch: ["webfetch", "web_fetch"],
		websearch: ["websearch", "web_search"],
		todowrite: ["todowrite", "todo_write"],
		skill: ["skill"],
	}),
)

export const isOpenCodeNativeToolAllowed = (
	builtins: BuiltinTools | undefined,
	toolName: string,
): boolean => {
	const mapped = OPENCODE_NATIVE_TO_BUILTIN.get(toolName)
	return mapped === undefined || builtinPermission(builtins, mapped) === "allow"
}

export const openCodeReplacedCheckfuTools = (
	activeNativeNames: ReadonlySet<string>,
	retainedBuiltins: ReadonlySet<string>,
): ReadonlySet<string> => {
	const replaced = new Set<string>()
	for (const name of [...activeNativeNames, ...retainedBuiltins]) {
		replaced.add(name)
		for (const alias of OPENCODE_NATIVE_TO_CHECKFU_TOOLS.get(name) ?? []) {
			replaced.add(alias)
		}
	}
	return replaced
}

/** OpenCode built-ins that are unsupported or superseded by Checkfu tools in workerd. */
export const OPENCODE_UNSUPPORTED_BUILTIN_TOOLS = new Set([
	"generate_image",
	"generate_video",
	"question",
	"subagent",
	"task",
	"batch",
	"lsp",
	"codesearch",
	"websearch",
	"cd",
	"machine",
	"artifact",
	"automation",
	"opencode",
	"file_diff",
	"session_search",
	"session_interrupt",
	"mcp_events",
	"mcp_resource",
])

export interface OpenCodeNativeToolDefinition {
	readonly name: string
	readonly description: string
	readonly input: Schema.JsonObject
	readonly options: { readonly codemode: false }
	readonly execute: (
		input: unknown,
		context: { readonly signal: AbortSignal },
	) => Promise<{
		readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
		readonly metadata: Readonly<Record<string, Schema.Json>>
	}>
}

export interface OpenCodeVirtualSkillRecord {
	readonly id: string
	readonly name: string
	readonly description: string
	readonly path: string
	readonly content: string
}

const isJsonObject = Schema.is(Schema.JsonObject)

const asObject = (value: unknown): Schema.JsonObject => (isJsonObject(value) ? value : {})

const asString = (obj: Schema.JsonObject, ...keys: ReadonlyArray<string>): string | undefined => {
	for (const key of keys) {
		const value = obj[key]
		if (typeof value === "string") {
			return value
		}
	}
	return undefined
}

const asInt = (obj: Schema.JsonObject, ...keys: ReadonlyArray<string>): number | undefined => {
	for (const key of keys) {
		const value = obj[key]
		if (typeof value === "number" && Number.isInteger(value)) {
			return value
		}
	}
	return undefined
}

const normalizeWorkspacePath = (raw: string, root: string): string => {
	const trimmed = raw.trim()
	if (trimmed === "" || trimmed === "." || trimmed === root) {
		return ""
	}
	const rootPrefix = root.endsWith("/") ? root : `${root}/`
	const withoutRoot = trimmed.startsWith(rootPrefix)
		? trimmed.slice(rootPrefix.length)
		: trimmed.startsWith("/")
			? trimmed.slice(1)
			: trimmed
	const segments: Array<string> = []
	for (const segment of withoutRoot.split("/")) {
		if (segment === "" || segment === ".") {
			continue
		}
		if (segment === "..") {
			if (segments.length === 0) {
				throw new Error(`Path escapes workspace root: ${raw}`)
			}
			segments.pop()
			continue
		}
		segments.push(segment)
	}
	return segments.join("/")
}

const globToRegExp = (pattern: string): RegExp => {
	const normalized = pattern.replace(/^\.\//u, "").replace(/^\/+/u, "")
	let regex = "^"
	let i = 0
	while (i < normalized.length) {
		const ch = normalized.charAt(i)
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?"
					i += 3
					continue
				}
				regex += ".*"
				i += 2
				continue
			}
			regex += "[^/]*"
			i += 1
			continue
		}
		if (ch === "?") {
			regex += "[^/]"
			i += 1
			continue
		}
		if (ch === "{") {
			const end = normalized.indexOf("}", i + 1)
			if (end !== -1) {
				const choices = normalized
					.slice(i + 1, end)
					.split(",")
					.map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`))
				regex += `(?:${choices.join("|")})`
				i = end + 1
				continue
			}
		}
		regex += ch.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)
		i += 1
	}
	regex += "$"
	return new RegExp(regex)
}

const walkWorkspaceFiles = async (
	fs: HarnessWorkspaceNativeFs,
	baseDir: string,
	signal: AbortSignal,
	limit = 2000,
): Promise<ReadonlyArray<string>> => {
	const results: Array<string> = []
	const queue: Array<string> = [baseDir]
	while (queue.length > 0 && results.length < limit) {
		signal.throwIfAborted()
		const current = queue.shift()
		if (current === undefined) {
			break
		}
		let entries
		try {
			entries = await fs.listDir(current, signal)
		} catch {
			continue
		}
		for (const entry of entries) {
			if (entry.type === "directory" && SKIPPED_DIRS.has(entry.name)) {
				continue
			}
			const rel = current === "" ? entry.name : `${current}/${entry.name}`
			if (entry.type === "directory") {
				queue.push(rel)
			} else if (entry.type === "file") {
				results.push(rel)
				if (results.length >= limit) {
					break
				}
			}
		}
	}
	return results
}

const textOut = (text: string, metadata: Readonly<Record<string, Schema.Json>> = {}) => ({
	content: [{ type: "text" as const, text }],
	metadata,
})

const applyPatchText = async (
	fs: HarnessWorkspaceNativeFs,
	root: string,
	patchText: string,
	signal: AbortSignal,
): Promise<string> => {
	const lines = patchText.replaceAll("\r\n", "\n").split("\n")
	const changes: Array<string> = []
	let index = 0
	while (index < lines.length) {
		signal.throwIfAborted()
		const line = lines[index] ?? ""
		if (line.startsWith("*** Add File: ")) {
			const rel = normalizeWorkspacePath(line.slice("*** Add File: ".length), root)
			index += 1
			const body: Array<string> = []
			for (
				let entry = lines[index];
				entry !== undefined && !entry.startsWith("*** ");
				entry = lines[index]
			) {
				body.push(entry.startsWith("+") ? entry.slice(1) : entry)
				index += 1
			}
			await fs.writeBytes(rel, encoder.encode(body.join("\n")), signal)
			changes.push(`A ${rel}`)
			continue
		}
		if (line.startsWith("*** Delete File: ")) {
			const rel = normalizeWorkspacePath(line.slice("*** Delete File: ".length), root)
			await fs.deleteFile(rel, signal)
			changes.push(`D ${rel}`)
			index += 1
			continue
		}
		if (line.startsWith("*** Update File: ")) {
			const rel = normalizeWorkspacePath(line.slice("*** Update File: ".length), root)
			index += 1
			let destination = rel
			const move = lines[index]
			if (move?.startsWith("*** Move to: ") === true) {
				destination = normalizeWorkspacePath(move.slice("*** Move to: ".length), root)
				index += 1
			}
			const existing = decoder.decode(await fs.readBytes(rel, signal)).replaceAll("\r\n", "\n")
			let updated = existing
			const hunkLines: Array<string> = []
			for (
				let entry = lines[index];
				entry !== undefined && !entry.startsWith("*** ");
				entry = lines[index]
			) {
				hunkLines.push(entry)
				index += 1
			}
			const hunks: Array<Array<string>> = []
			let current: Array<string> = []
			for (const hl of hunkLines) {
				if (hl.startsWith("@@")) {
					if (current.length > 0) {
						hunks.push(current)
					}
					current = []
				} else {
					current.push(hl)
				}
			}
			if (current.length > 0) {
				hunks.push(current)
			}
			for (const hunk of hunks) {
				const before: Array<string> = []
				const after: Array<string> = []
				for (const hl of hunk) {
					if (hl.startsWith("-")) {
						before.push(hl.slice(1))
					} else if (hl.startsWith("+")) {
						after.push(hl.slice(1))
					} else if (hl.startsWith(" ")) {
						before.push(hl.slice(1))
						after.push(hl.slice(1))
					}
				}
				const beforeBlock = before.join("\n")
				const afterBlock = after.join("\n")
				const matchPos = updated.indexOf(beforeBlock)
				if (matchPos === -1) {
					throw new Error(`Patch hunk did not match file '${rel}'.`)
				}
				updated =
					updated.slice(0, matchPos) + afterBlock + updated.slice(matchPos + beforeBlock.length)
			}
			await fs.writeBytes(destination, encoder.encode(updated), signal)
			if (destination !== rel) {
				await fs.deleteFile(rel, signal)
			}
			changes.push(`M ${destination}`)
			continue
		}
		index += 1
	}
	if (changes.length === 0) {
		throw new Error("Patch contained no file operations.")
	}
	return `Applied patch:\n${changes.join("\n")}`
}

/** Converts Checkfu virtual skills into OpenCode `Skill.Info`-compatible records. */
export const toOpenCodeVirtualSkills = (
	skills: ReadonlyArray<HarnessWorkspaceNativeSkill>,
): ReadonlyArray<OpenCodeVirtualSkillRecord> =>
	skills.map((skill) => ({
		id: `checkfu:${skill.name}`,
		name: skill.name,
		description:
			skill.whenToUse !== undefined && skill.whenToUse.trim() !== ""
				? `${skill.description} (When to use: ${skill.whenToUse})`
				: skill.description,
		path: skill.path ?? `/mnt/skills/${skill.name}/SKILL.md`,
		content: skill.content ?? "",
	}))

/**
 * Builds OpenCode-native tool definitions (`read`, `write`, `edit`, `patch`, `glob`, `grep`,
 * `shell`, plus capability-gated `webfetch` and `websearch`) backed directly by Checkfu's
 * Workspace DO (`native.fs`), SandboxMachine (`native.shell`), and C15 egress (`native.web`).
 */
export const createOpenCodeNativeToolDefinitions = (
	native: HarnessWorkspaceNative,
): ReadonlyArray<OpenCodeNativeToolDefinition> => {
	const root = native.fs?.root ?? native.cwd ?? "/workspace"
	const defs: Array<OpenCodeNativeToolDefinition> = []
	const fs = native.fs

	if (fs !== undefined) {
		defs.push(
			{
				name: "read",
				description:
					"Read a file or directory from the workspace. Supports 1-based line offset and limit.",
				input: {
					type: "object",
					properties: {
						filePath: { type: "string", description: "Workspace path to read." },
						path: { type: "string", description: "Alias for filePath." },
						offset: { type: "integer", description: "1-based starting line number." },
						limit: { type: "integer", description: "Maximum number of lines to return." },
					},
				},
				options: { codemode: false },
				execute: async (rawInput, { signal }) => {
					const args = asObject(rawInput)
					const rawPath = asString(args, "filePath", "path")
					if (rawPath === undefined || rawPath.trim() === "") {
						throw new Error("read requires 'filePath'.")
					}
					const rel = normalizeWorkspacePath(rawPath, root)
					const stat = rel === "" ? { type: "directory" as const } : await fs.stat(rel, signal)
					if (stat === undefined) {
						throw new Error(`File not found: ${rawPath}`)
					}
					if (stat.type === "directory") {
						const entries = await fs.listDir(rel, signal)
						const listing = entries
							.map((entry) => (entry.type === "directory" ? `${entry.name}/` : entry.name))
							.sort()
							.join("\n")
						return textOut(listing || "(empty directory)", { path: rel, type: "directory" })
					}
					const content = decoder.decode(await fs.readBytes(rel, signal))
					const lines = content.split("\n")
					const startLine = Math.max(1, asInt(args, "offset") ?? 1)
					const maxLines = Math.max(
						1,
						Math.min(asInt(args, "limit") ?? MAX_READ_LINES, MAX_READ_LINES),
					)
					const slice = lines.slice(startLine - 1, startLine - 1 + maxLines)
					const formatted = slice
						.map((line, idx) => {
							const clamped =
								line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}...` : line
							return `${String(startLine + idx).padStart(5, "0")}| ${clamped}`
						})
						.join("\n")
					return textOut(formatted, {
						path: rel,
						totalLines: lines.length,
						truncated: startLine - 1 + slice.length < lines.length,
					})
				},
			},
			{
				name: "write",
				description:
					"Write UTF-8 text content to a file in the workspace, creating or replacing it.",
				input: {
					type: "object",
					properties: {
						filePath: { type: "string", description: "Workspace file path to write." },
						path: { type: "string", description: "Alias for filePath." },
						content: { type: "string", description: "Full file content." },
					},
					required: ["content"],
				},
				options: { codemode: false },
				execute: async (rawInput, { signal }) => {
					const args = asObject(rawInput)
					const rawPath = asString(args, "filePath", "path")
					const content = asString(args, "content")
					if (rawPath === undefined || content === undefined) {
						throw new Error("write requires 'filePath' and 'content'.")
					}
					const rel = normalizeWorkspacePath(rawPath, root)
					if (rel === "") {
						throw new Error("write requires a file path, not the workspace root.")
					}
					const bytes = encoder.encode(content)
					await fs.writeBytes(rel, bytes, signal)
					return textOut(`Wrote ${bytes.byteLength} bytes to ${rel}`, {
						path: rel,
						bytes: bytes.byteLength,
					})
				},
			},
			{
				name: "edit",
				description: "Perform an exact string replacement in a workspace file.",
				input: {
					type: "object",
					properties: {
						filePath: { type: "string", description: "Workspace file path to edit." },
						path: { type: "string", description: "Alias for filePath." },
						oldString: { type: "string", description: "Exact text to replace." },
						newString: { type: "string", description: "Replacement text." },
						replaceAll: { type: "boolean", description: "Replace every occurrence if true." },
					},
					required: ["oldString", "newString"],
				},
				options: { codemode: false },
				execute: async (rawInput, { signal }) => {
					const args = asObject(rawInput)
					const rawPath = asString(args, "filePath", "path")
					const oldString = asString(args, "oldString")
					const newString = asString(args, "newString")
					const replaceAll = args["replaceAll"] === true
					if (rawPath === undefined || oldString === undefined || newString === undefined) {
						throw new Error("edit requires 'filePath', 'oldString', and 'newString'.")
					}
					if (oldString === newString) {
						throw new Error("oldString and newString must differ.")
					}
					const rel = normalizeWorkspacePath(rawPath, root)
					const current = decoder.decode(await fs.readBytes(rel, signal))
					const firstIdx = current.indexOf(oldString)
					if (firstIdx === -1) {
						throw new Error(`oldString not found in ${rel}.`)
					}
					if (!replaceAll && current.indexOf(oldString, firstIdx + oldString.length) !== -1) {
						throw new Error(
							`oldString matched multiple locations in ${rel}; provide more context or set replaceAll=true.`,
						)
					}
					const next = replaceAll
						? current.replaceAll(oldString, newString)
						: current.slice(0, firstIdx) + newString + current.slice(firstIdx + oldString.length)
					await fs.writeBytes(rel, encoder.encode(next), signal)
					return textOut(`Edited ${rel}`, { path: rel })
				},
			},
			{
				name: "patch",
				description:
					"Apply a structured multi-file patch (*** Begin Patch / *** Add File / *** Update File / *** Delete File).",
				input: {
					type: "object",
					properties: {
						patchText: { type: "string", description: "Full patch text to apply." },
					},
					required: ["patchText"],
				},
				options: { codemode: false },
				execute: async (rawInput, { signal }) => {
					const args = asObject(rawInput)
					const patchText = asString(args, "patchText")
					if (patchText === undefined || patchText.trim() === "") {
						throw new Error("patch requires 'patchText'.")
					}
					const summary = await applyPatchText(fs, root, patchText, signal)
					return textOut(summary)
				},
			},
			{
				name: "glob",
				description: "Find workspace files matching a glob pattern.",
				input: {
					type: "object",
					properties: {
						pattern: { type: "string", description: "Glob pattern (e.g. '**/*.ts')." },
						path: { type: "string", description: "Optional base directory inside workspace." },
					},
					required: ["pattern"],
				},
				options: { codemode: false },
				execute: async (rawInput, { signal }) => {
					const args = asObject(rawInput)
					const pattern = asString(args, "pattern")
					if (pattern === undefined || pattern.trim() === "") {
						throw new Error("glob requires 'pattern'.")
					}
					const base = asString(args, "path")
					const baseDir = base === undefined ? "" : normalizeWorkspacePath(base, root)
					const matcher = globToRegExp(pattern)
					const files = await walkWorkspaceFiles(fs, baseDir, signal)
					const matched: Array<string> = []
					for (const rel of files) {
						const relativeToBase =
							baseDir === ""
								? rel
								: rel.startsWith(`${baseDir}/`)
									? rel.slice(baseDir.length + 1)
									: rel
						if (matcher.test(relativeToBase) || matcher.test(rel)) {
							matched.push(rel)
							if (matched.length >= MAX_SEARCH_RESULTS) {
								break
							}
						}
					}
					return textOut(matched.length === 0 ? "No files matched." : matched.join("\n"), {
						count: matched.length,
					})
				},
			},
			{
				name: "grep",
				description: "Search file contents in the workspace using a regular expression.",
				input: {
					type: "object",
					properties: {
						pattern: { type: "string", description: "Regular expression pattern." },
						path: { type: "string", description: "Optional directory or file path." },
						include: { type: "string", description: "Optional file glob filter (e.g. '*.ts')." },
					},
					required: ["pattern"],
				},
				options: { codemode: false },
				execute: async (rawInput, { signal }) => {
					const args = asObject(rawInput)
					const pattern = asString(args, "pattern")
					if (pattern === undefined || pattern === "") {
						throw new Error("grep requires 'pattern'.")
					}
					let regex: RegExp
					try {
						regex = new RegExp(pattern)
					} catch (error) {
						throw new Error(
							`Invalid regular expression '${pattern}': ${error instanceof Error ? error.message : String(error)}`,
							{ cause: error },
						)
					}
					const base = asString(args, "path")
					const baseRel = base === undefined ? "" : normalizeWorkspacePath(base, root)
					const include = asString(args, "include")
					const includeMatcher = include === undefined ? undefined : globToRegExp(include)
					let candidates: ReadonlyArray<string>
					if (baseRel !== "") {
						const stat = await fs.stat(baseRel, signal)
						candidates =
							stat?.type === "file" ? [baseRel] : await walkWorkspaceFiles(fs, baseRel, signal)
					} else {
						candidates = await walkWorkspaceFiles(fs, "", signal)
					}
					const matches: Array<string> = []
					for (const rel of candidates) {
						signal.throwIfAborted()
						if (includeMatcher !== undefined) {
							const basename = rel.split("/").at(-1) ?? rel
							if (!includeMatcher.test(rel) && !includeMatcher.test(basename)) {
								continue
							}
						}
						let bytes: Uint8Array
						try {
							bytes = await fs.readBytes(rel, signal)
						} catch {
							continue
						}
						if (bytes.byteLength > MAX_GREP_FILE_BYTES) {
							continue
						}
						const text = decoder.decode(bytes)
						const lines = text.split("\n")
						for (const [lineIdx, line] of lines.entries()) {
							if (regex.test(line)) {
								const clipped =
									line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}...` : line
								matches.push(`${rel}:${lineIdx + 1}: ${clipped}`)
								if (matches.length >= MAX_SEARCH_RESULTS) {
									break
								}
							}
						}
						if (matches.length >= MAX_SEARCH_RESULTS) {
							break
						}
					}
					return textOut(matches.length === 0 ? "No matches found." : matches.join("\n"), {
						count: matches.length,
					})
				},
			},
		)
	}

	const shell = native.shell
	if (shell !== undefined) {
		defs.push({
			name: "shell",
			description: "Execute a shell command in the session sandbox workspace.",
			input: {
				type: "object",
				properties: {
					command: { type: "string", description: "Shell command to execute." },
					description: { type: "string", description: "Short description of the command." },
					workdir: { type: "string", description: "Optional working directory." },
					timeout: { type: "integer", description: "Optional timeout in milliseconds." },
				},
				required: ["command"],
			},
			options: { codemode: false },
			execute: async (rawInput, { signal }) => {
				const args = asObject(rawInput)
				const command = asString(args, "command")
				if (command === undefined || command.trim() === "") {
					throw new Error("shell requires 'command'.")
				}
				const defaultTimeout = shell.defaultTimeoutMs ?? 120_000
				const maxTimeout = shell.maxTimeoutMs ?? 600_000
				const requested = asInt(args, "timeout")
				const timeoutMs = Math.max(1000, Math.min(requested ?? defaultTimeout, maxTimeout))
				const cwd = asString(args, "workdir") ?? native.cwd ?? root
				const result = await shell.exec({
					command,
					cwd,
					timeoutMs,
					signal,
				})
				const parts: Array<string> = []
				if (result.stdout !== "") {
					parts.push(result.stdout)
				}
				if (result.stderr !== "") {
					parts.push(result.stderr)
				}
				if (result.timedOut) {
					parts.push(`[Command timed out after ${timeoutMs}ms]`)
				}
				if (result.aborted) {
					parts.push("[Command aborted]")
				}
				const output = parts.join(parts.length > 1 ? "\n" : "") || "(no output)"
				const exitCode = result.exitCode ?? (result.timedOut ? 124 : 1)
				if (exitCode !== 0) {
					return textOut(`Exit code ${exitCode}\n${output}`, { exitCode })
				}
				return textOut(output, { exitCode })
			},
		})
	}

	const webFetch = native.web?.fetch
	if (webFetch !== undefined) {
		defs.push({
			name: "webfetch",
			description: "Fetch content from an HTTP/HTTPS URL through the session egress policy.",
			input: {
				type: "object",
				properties: {
					url: { type: "string", description: "HTTP or HTTPS URL to fetch." },
					format: {
						type: "string",
						enum: ["text", "markdown", "html"],
						description: "Preferred output format.",
					},
				},
				required: ["url"],
			},
			options: { codemode: false },
			execute: async (rawInput, { signal }) => {
				const args = asObject(rawInput)
				const url = asString(args, "url")
				if (url === undefined || url.trim() === "") {
					throw new Error("webfetch requires 'url'.")
				}
				const response = await webFetch({ url }, signal)
				const header = `URL: ${response.url}\nStatus: ${response.statusCode}${
					response.contentType === undefined ? "" : `\nContent-Type: ${response.contentType}`
				}`
				const suffix = response.truncated === true ? "\n[Response truncated]" : ""
				return textOut(`${header}\n\n${response.body}${suffix}`, {
					statusCode: response.statusCode,
					url: response.url,
				})
			},
		})
	}

	const webSearch = native.web?.search
	if (webSearch !== undefined) {
		defs.push({
			name: "websearch",
			description: "Search the web when session networking allows web search.",
			input: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query." },
					numResults: { type: "integer", description: "Maximum number of results." },
				},
				required: ["query"],
			},
			options: { codemode: false },
			execute: async (rawInput, { signal }) => {
				const args = asObject(rawInput)
				const query = asString(args, "query")
				if (query === undefined || query.trim() === "") {
					throw new Error("websearch requires 'query'.")
				}
				const maxResults = asInt(args, "numResults")
				const result = await webSearch(
					{ query, ...(maxResults === undefined ? {} : { maxResults }) },
					signal,
				)
				const lines: Array<string> = []
				if (result.content !== undefined && result.content !== "") {
					lines.push(result.content)
				}
				for (const source of result.sources) {
					const title = source.title ?? source.url
					const snippet = source.snippet ?? source.summary ?? ""
					lines.push(
						snippet === ""
							? `- ${title} (${source.url})`
							: `- ${title} (${source.url}): ${snippet}`,
					)
				}
				return textOut(lines.join("\n") || "No results found.", {
					count: result.sources.length,
				})
			},
		})
	}

	return defs
}
