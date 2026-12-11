import {
	ProtocolError,
	ProtocolErrorCode,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server"
import * as Schema from "effect/Schema"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../../Protocol/SessionFields.ts"
import { truncateText } from "../../Protocol/TextBounds.ts"
import { modelToolContent, modelToolText } from "../HarnessTools.ts"
import type { HarnessToolDeclaration, HarnessToolHost, HarnessToolResult } from "../HarnessTools.ts"
import type { HarnessTurnRequest } from "../TurnContract.ts"
import { readNativeBody } from "./NativeBody.ts"
import type { ObservedToolLedger } from "./ObservedTools.ts"
import type { makeWaitOrchestrator } from "./WaitOrchestrator.ts"

export const CHECKFU_MCP_DEFERRED_META = "checkfu/deferred"
const CHECKFU_MCP_TOOL_USE_ID_META = "checkfu/toolUseId"

/** Built-in workspace tools owned natively by G2 container harnesses rather than Checkfu MCP. */
export const NATIVE_BUILTIN_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
	"apply_patch",
	"bash",
	"edit",
	"find",
	"glob",
	"grep",
	"ls",
	"read",
	"read_image",
	"shell",
	"skill",
	"todo_write",
	"web_fetch",
	"web_search",
	"write",
])

interface CheckfuMemoryEntry {
	readonly key: string
	readonly sha256: string
	readonly content?: string
	readonly bytes?: number
}

interface CheckfuMemoryBridge {
	readonly read: (key: string, signal: AbortSignal) => Promise<CheckfuMemoryEntry | undefined>
	readonly write: (key: string, content: string, signal: AbortSignal) => Promise<CheckfuMemoryEntry>
	readonly list: (
		prefix: string | undefined,
		signal: AbortSignal,
	) => Promise<ReadonlyArray<CheckfuMemoryEntry>>
	readonly delete: (key: string, signal: AbortSignal) => Promise<boolean>
}

interface CheckfuFilesBridge {
	readonly readUpload: (
		path: string,
		options: { readonly offset?: number; readonly limitBytes?: number },
		signal: AbortSignal,
	) => Promise<{ readonly text: string; readonly truncated: boolean; readonly totalBytes: number }>
	readonly readArtifact: (
		id: string,
		options: { readonly offset?: number; readonly limitBytes?: number },
		signal: AbortSignal,
	) => Promise<{ readonly text: string; readonly truncated: boolean; readonly totalBytes: number }>
	readonly copyUploadToWorkspace: (
		uploadPath: string,
		workspacePath: string,
		signal: AbortSignal,
	) => Promise<{ readonly workspacePath: string; readonly bytes: number }>
}

export interface CheckfuMcpOptions {
	readonly turn: HarnessTurnRequest
	readonly tools: HarnessToolHost
	readonly signal: AbortSignal
	readonly authorize: (request: Request) => boolean
	readonly active: () => boolean
	readonly waitOrchestrator?: ReturnType<typeof makeWaitOrchestrator>
	readonly observed?: ObservedToolLedger
	readonly memory?: CheckfuMemoryBridge
	readonly files?: CheckfuFilesBridge
	readonly excludeNativeBuiltins?: boolean
	readonly excludedBuiltins?: ReadonlySet<string>
	readonly maxBodyBytes?: number
}

const isJsonObject = Schema.is(Schema.JsonObject)

const toInputSchema = (parameters: unknown) => ({
	...(isJsonObject(parameters) ? parameters : {}),
	type: "object" as const,
})
const decodeMcpBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const isToolCallParams = Schema.is(
	Schema.Struct({
		name: Schema.String,
		arguments: Schema.optionalKey(Schema.JsonObject),
		_meta: Schema.optionalKey(Schema.JsonObject),
	}),
)

const isSafeRelativePath = (path: string): boolean => {
	if (path === "" || path.startsWith("/") || path.includes("\0")) {
		return false
	}
	return !path.split("/").some((segment) => segment === "..")
}

const memoryToolDeclarations = (): ReadonlyArray<HarnessToolDeclaration> => [
	{
		name: "memory_read",
		description: "Read a live entry from the Agent's persistent Memory Store by key.",
		readOnlyHint: true,
		parameters: {
			type: "object",
			properties: { key: { type: "string", description: "Memory key to read." } },
			required: ["key"],
			additionalProperties: false,
		},
	},
	{
		name: "memory_write",
		description:
			"Immediately write UTF-8 content to the Agent's persistent Memory Store (SHA-256 content-addressed).",
		parameters: {
			type: "object",
			properties: {
				key: { type: "string", description: "Memory key to write." },
				content: { type: "string", description: "UTF-8 text content to persist." },
			},
			required: ["key", "content"],
			additionalProperties: false,
		},
	},
	{
		name: "memory_list",
		description: "List keys currently stored in the Agent's persistent Memory Store.",
		readOnlyHint: true,
		parameters: {
			type: "object",
			properties: {
				prefix: { type: "string", description: "Optional key prefix filter." },
			},
			additionalProperties: false,
		},
	},
	{
		name: "memory_delete",
		description: "Delete a key from the Agent's persistent Memory Store.",
		parameters: {
			type: "object",
			properties: { key: { type: "string", description: "Memory key to delete." } },
			required: ["key"],
			additionalProperties: false,
		},
	},
]

const fileToolDeclarations = (): ReadonlyArray<HarnessToolDeclaration> => [
	{
		name: "read_upload",
		description: "Read a bounded text slice from a Session upload.",
		readOnlyHint: true,
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Relative upload path." },
				offset: { type: "integer", description: "Optional byte offset." },
				limit_bytes: { type: "integer", description: "Optional byte cap." },
			},
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "read_artifact",
		description: "Read a bounded text slice from a saved Session artifact.",
		readOnlyHint: true,
		parameters: {
			type: "object",
			properties: {
				id: { type: "string", description: "Artifact ID." },
				offset: { type: "integer", description: "Optional byte offset." },
				limit_bytes: { type: "integer", description: "Optional byte cap." },
			},
			required: ["id"],
			additionalProperties: false,
		},
	},
	{
		name: "copy_upload_to_workspace",
		description:
			"Copy an uploaded file into the session workspace so native tools can operate on it.",
		parameters: {
			type: "object",
			properties: {
				upload_path: { type: "string", description: "Relative upload path." },
				workspace_path: {
					type: "string",
					description: "Destination relative path inside workspace.",
				},
			},
			required: ["upload_path", "workspace_path"],
			additionalProperties: false,
		},
	},
]

const textResult = (text: string, isError = false): HarnessToolResult => ({
	isError,
	content: [{ type: "text", text: truncateText(text, MAX_TOOL_RESULT_TEXT_LENGTH) }],
})

const handleMemoryCall = async (
	memory: CheckfuMemoryBridge,
	name: string,
	args: Schema.JsonObject,
	signal: AbortSignal,
): Promise<HarnessToolResult | undefined> => {
	if (name === "memory_read") {
		const key = typeof args["key"] === "string" ? args["key"].trim() : ""
		if (key === "") {
			return textResult("memory_read requires a non-empty 'key'.", true)
		}
		const entry = await memory.read(key, signal)
		if (entry === undefined) {
			return textResult(`Memory key not found: ${key}`, true)
		}
		return textResult(JSON.stringify(entry))
	}
	if (name === "memory_write") {
		const key = typeof args["key"] === "string" ? args["key"].trim() : ""
		const content = typeof args["content"] === "string" ? args["content"] : undefined
		if (key === "" || content === undefined) {
			return textResult("memory_write requires string 'key' and 'content'.", true)
		}
		const saved = await memory.write(key, content, signal)
		return textResult(JSON.stringify(saved))
	}
	if (name === "memory_list") {
		const prefix = typeof args["prefix"] === "string" ? args["prefix"] : undefined
		const entries = await memory.list(prefix, signal)
		return textResult(JSON.stringify({ entries }))
	}
	if (name === "memory_delete") {
		const key = typeof args["key"] === "string" ? args["key"].trim() : ""
		if (key === "") {
			return textResult("memory_delete requires a non-empty 'key'.", true)
		}
		const deleted = await memory.delete(key, signal)
		return textResult(JSON.stringify({ key, deleted }))
	}
	return undefined
}

const clampByteBound = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isInteger(value) && value >= 0
		? Math.min(value, MAX_TOOL_RESULT_TEXT_LENGTH)
		: undefined

const handleFilesCall = async (
	files: CheckfuFilesBridge,
	name: string,
	args: Schema.JsonObject,
	signal: AbortSignal,
): Promise<HarnessToolResult | undefined> => {
	if (name === "read_upload") {
		const path = typeof args["path"] === "string" ? args["path"].trim() : ""
		if (!isSafeRelativePath(path)) {
			return textResult("read_upload requires a relative path without '..'.", true)
		}
		const offset = clampByteBound(args["offset"])
		const limitBytes = clampByteBound(args["limit_bytes"]) ?? MAX_TOOL_RESULT_TEXT_LENGTH
		const read = await files.readUpload(
			path,
			{ ...(offset === undefined ? {} : { offset }), limitBytes },
			signal,
		)
		return textResult(
			read.truncated
				? `${read.text}\n[Upload truncated; total ${read.totalBytes} bytes.]`
				: read.text,
		)
	}
	if (name === "read_artifact") {
		const id = typeof args["id"] === "string" ? args["id"].trim() : ""
		if (id === "") {
			return textResult("read_artifact requires a non-empty 'id'.", true)
		}
		const offset = clampByteBound(args["offset"])
		const limitBytes = clampByteBound(args["limit_bytes"]) ?? MAX_TOOL_RESULT_TEXT_LENGTH
		const read = await files.readArtifact(
			id,
			{ ...(offset === undefined ? {} : { offset }), limitBytes },
			signal,
		)
		return textResult(
			read.truncated
				? `${read.text}\n[Artifact truncated; total ${read.totalBytes} bytes.]`
				: read.text,
		)
	}
	if (name === "copy_upload_to_workspace") {
		const uploadPath = typeof args["upload_path"] === "string" ? args["upload_path"].trim() : ""
		const workspacePath =
			typeof args["workspace_path"] === "string" ? args["workspace_path"].trim() : ""
		if (!isSafeRelativePath(uploadPath) || !isSafeRelativePath(workspacePath)) {
			return textResult("copy_upload_to_workspace requires relative paths without '..'.", true)
		}
		const copied = await files.copyUploadToWorkspace(uploadPath, workspacePath, signal)
		return textResult(JSON.stringify(copied))
	}
	return undefined
}

const toMcpContent = (result: HarnessToolResult, truncated?: true) =>
	modelToolContent(result, truncated).map((part) =>
		part.type === "text"
			? { type: "text" as const, text: part.text }
			: { type: "image" as const, data: part.data, mimeType: part.mimeType },
	)

const empty = (status: number) => new Response(null, { status })

export const createCheckfuMcpHandler = (options: CheckfuMcpOptions) => {
	const excludeBuiltins = options.excludeNativeBuiltins !== false
	const excludedBuiltins = options.excludedBuiltins ?? NATIVE_BUILTIN_WORKSPACE_TOOLS

	const listAllTools = async (
		signal: AbortSignal,
	): Promise<ReadonlyArray<HarnessToolDeclaration>> => {
		const hostTools = await options.tools.list(options.turn, signal)
		const seen = new Set<string>()
		const merged: Array<HarnessToolDeclaration> = []
		for (const tool of hostTools) {
			if (excludeBuiltins && excludedBuiltins.has(tool.name)) {
				continue
			}
			if (seen.has(tool.name)) {
				continue
			}
			seen.add(tool.name)
			merged.push(tool)
		}
		if (options.memory !== undefined) {
			for (const tool of memoryToolDeclarations()) {
				if (!seen.has(tool.name)) {
					seen.add(tool.name)
					merged.push(tool)
				}
			}
		}
		if (options.files !== undefined) {
			for (const tool of fileToolDeclarations()) {
				if (!seen.has(tool.name)) {
					seen.add(tool.name)
					merged.push(tool)
				}
			}
		}
		return merged
	}

	return {
		listTools: listAllTools,
		fetch: async (request: Request): Promise<Response> => {
			if (!options.active() || options.signal.aborted || !options.authorize(request)) {
				return empty(404)
			}
			if (request.method !== "POST") {
				return empty(405)
			}
			const signal = AbortSignal.any([request.signal, options.signal])
			let parsedBody: Schema.JsonObject
			try {
				const raw = await readNativeBody(request, signal, options.maxBodyBytes)
				if (raw === null) {
					return empty(413)
				}
				parsedBody = decodeMcpBody(raw)
			} catch {
				return empty(400)
			}
			if (!options.active()) {
				return empty(404)
			}

			const server = new Server({ name: "checkfu", version: "2" }, { capabilities: { tools: {} } })
			server.setRequestHandler("tools/list", async () => {
				const declarations = await listAllTools(signal)
				return {
					tools: declarations.map((tool) => ({
						name: tool.name,
						description: tool.description,
						inputSchema: toInputSchema(tool.parameters),
						...(tool.readOnlyHint === true || tool.parallel === true
							? { annotations: { readOnlyHint: true } }
							: {}),
					})),
				}
			})

			server.setRequestHandler("tools/call", async ({ params }) => {
				if (!options.active()) {
					throw new ProtocolError(
						ProtocolErrorCode.InvalidRequest,
						"The turn lease is no longer active.",
					)
				}
				if (!isToolCallParams(params)) {
					throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid tool call parameters.")
				}
				const name = params.name
				const args = params.arguments ?? {}
				const metaToolUseId =
					params._meta !== undefined && typeof params._meta["claudecode/toolUseId"] === "string"
						? params._meta["claudecode/toolUseId"]
						: undefined
				const rawCallId = metaToolUseId ?? crypto.randomUUID()

				if (excludeBuiltins && excludedBuiltins.has(name)) {
					throw new ProtocolError(
						ProtocolErrorCode.InvalidParams,
						`Tool '${name}' is owned by the native harness, not Checkfu MCP.`,
					)
				}

				const admission = options.observed?.recordStart({
					rawId: rawCallId,
					name,
					input: args,
				})
				if (admission !== undefined && !admission.allowed) {
					return {
						content: [
							{
								type: "text" as const,
								text: "This turn reached the maximum number of tool calls.",
							},
						],
						isError: true,
					}
				}

				const deliverResult = (result: HarnessToolResult, truncated?: true) => {
					options.observed?.recordResult({
						rawId: rawCallId,
						text: modelToolText(result, truncated),
						isError: result.isError,
						...(truncated === true ? { truncated: true as const } : {}),
					})
					return {
						content: toMcpContent(result, truncated),
						isError: result.isError,
					}
				}

				if (options.memory !== undefined) {
					const memResult = await handleMemoryCall(options.memory, name, args, signal)
					if (memResult !== undefined) {
						return deliverResult(memResult)
					}
				}
				if (options.files !== undefined) {
					const fileResult = await handleFilesCall(options.files, name, args, signal)
					if (fileResult !== undefined) {
						return deliverResult(fileResult)
					}
				}

				const outcome = await options.tools.call(
					options.turn,
					{
						id: admission?.allowed === true ? admission.toolUseId : rawCallId,
						name,
						arguments: args,
					},
					signal,
				)

				if (outcome.kind === "result") {
					return deliverResult(outcome.result, outcome.truncated)
				}

				// Tool requires confirmation or external custom-tool result: park immediately, wait up to W.
				if (options.waitOrchestrator !== undefined) {
					const resolution = await options.waitOrchestrator.parkAndWait(
						options.turn.operationId,
						outcome.action,
						signal,
					)
					if (resolution.mode === "warm") {
						return deliverResult(resolution.result)
					}
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								checkfu_deferred_wait: true,
								tool_use_id: outcome.action.tool_use_id,
								awaits: outcome.action.awaits,
							}),
						},
					],
					isError: false,
					_meta: {
						[CHECKFU_MCP_DEFERRED_META]: true,
						[CHECKFU_MCP_TOOL_USE_ID_META]: outcome.action.tool_use_id,
					},
				}
			})

			const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
			try {
				await server.connect(transport)
				const answer = await transport.handleRequest(request, { parsedBody })
				return options.active() ? answer : empty(404)
			} finally {
				await server.close()
			}
		},
	}
}
