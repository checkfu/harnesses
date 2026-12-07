import type { AgentTool, McpServerBinding } from "../Protocol/Connectors.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import type { ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import { isJsonValue } from "@earendil-works/chord/json"
import { renderToolSample } from "@earendil-works/pi-codemode/declarations"
import { CompactionTask, GenerationTask, hook } from "@earendil-works/pi-durable"
import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable"
import * as Schema from "effect/Schema"
import {
	LEGACY_DESCRIPTION_UNAVAILABLE,
	legacyDescribeTool,
	legacyDescriptionName,
	legacyDescriptionText,
	savedSearchDeclaration,
} from "../Harness/LegacyConnectorDiscovery.ts"
import type { legacySearchPage } from "../Harness/LegacyConnectorDiscovery.ts"
import { prepareMcpToolResult, publishedMcpResult } from "../Harness/McpToolResult.ts"
import type { ToolResultFile } from "../Workspace/ToolResultFiles.ts"
import {
	MAX_TOOL_LIST_BYTES,
	MCP_PUBLISHED_KEY,
	MCP_UNCONFIRMED_KEY,
	McpToolDescriptors,
	mcpFailureText,
	toolDisplay,
} from "./PiMcpTypes.ts"
import type {
	McpCallOutcome,
	McpFailureKind,
	McpListOutcome,
	McpToolDescriptor,
} from "./PiMcpTypes.ts"
import { MCP_AUTHENTICATION_FAILED, MCP_CONNECTION_FAILED } from "../Harness/TurnContract.ts"
import type { McpServerErrorType } from "../Harness/TurnContract.ts"
import { ACTION_MEMO, actionAuthorization, mcpPermission } from "./PiActions.ts"
import type { Permission } from "./PiActions.ts"
import { projectSavedConnectorMessages, savedConnectorDiscoveryOf } from "./SavedConnectorResults.ts"
import type { SavedConnectorResultProjection } from "./SavedConnectorResults.ts"
import type { PermissionSource } from "../Protocol/SessionFields.ts"
import { assignToolNames } from "./PiToolNames.ts"
import type { ToolNames } from "./PiToolNames.ts"
import { scriptOutputSchema } from "./PiToolSchema.ts"
import { MODEL_TEXT_LIMITS, boundModelOutput, fitsModelText } from "./PiToolText.ts"
import { schemaFault } from "./PiSchemaFault.ts"

export const MCP_EXTENSION_PREFIX = "checkfu.mcp."

export { MAX_TOOL_LIST_BYTES } from "./PiMcpTypes.ts"

export const MAX_TOOL_CATALOG_BYTES = 1024 * 1024

const MAX_UNAVAILABLE_REASON_LENGTH = 300

export const mcpToolPrefix = (server: string): string => `mcp__${server}__`

export type McpServerTools =
	| { readonly status: "listed"; readonly tools: ReadonlyArray<McpToolDescriptor> }
	| {
			readonly status: "unavailable"
			readonly reason: string
			readonly error_type?: McpServerErrorType
	  }

const toolsJson = Schema.fromJsonString(McpToolDescriptors)
const encodeTools = Schema.encodeSync(toolsJson)

export const mcpErrorType = (kind: McpFailureKind): McpServerErrorType =>
	kind === "authentication" ? MCP_AUTHENTICATION_FAILED : MCP_CONNECTION_FAILED

export interface McpUnavailable {
	readonly unavailable: string
	readonly retry: boolean
	readonly error_type: McpServerErrorType
	readonly message: string
}

const unusable = (toolList: string): McpUnavailable => ({
	unavailable: `its tool list ${toolList}`,
	retry: false,
	error_type: MCP_CONNECTION_FAILED,
	message: `The MCP server's tool list ${toolList}.`,
})

export const cacheableTools = (
	listed: McpListOutcome,
): { readonly tools: ReadonlyArray<McpToolDescriptor> } | McpUnavailable => {
	if (!listed.ok) {
		return listed.tooLarge === true
			? unusable(
					`is more than the ${MAX_TOOL_LIST_BYTES} bytes or the pages a session reads`,
				)
			: {
					unavailable: `its tools could not be listed (${truncateText(listed.message, MAX_UNAVAILABLE_REASON_LENGTH)})`,
					retry: true,
					error_type: mcpErrorType(listed.kind),
					message: listed.message,
				}
	}
	if (listed.tools === undefined) {
		return unusable("could not be read")
	}
	const text = encodeTools(listed.tools)
	const bytes = new TextEncoder().encode(text).byteLength
	return bytes <= MAX_TOOL_LIST_BYTES
		? { tools: listed.tools }
		: unusable(
				`is ${bytes} bytes, more than the ${MAX_TOOL_LIST_BYTES} a session keeps`,
			)
}

const OPEN_SCHEMA: Schema.JsonObject = { type: "object" }
const UNCHECKED_INPUT =
	"The input schema this tool's server published could not be used, so arguments are sent to it unchecked."
type McpServerKind = "MCP server" | "HTTP API"

export const mcpToolDeclaration = (tool: McpToolDescriptor) => {
	const checked = schemaFault(tool.inputSchema) === null
	const outputSchema =
		tool.outputSchema !== undefined && schemaFault(tool.outputSchema) === null
			? tool.outputSchema
			: undefined
	return {
		...(tool.title === undefined ? {} : { title: tool.title }),
		description: checked ? tool.description : `${tool.description} ${UNCHECKED_INPUT}`.trim(),
		parameters: checked ? tool.inputSchema : OPEN_SCHEMA,
		outputSchema,
	}
}

const utf8 = new TextEncoder()

const catalogBytes = (
	server: string,
	tools: ReadonlyArray<McpToolDescriptor>,
	kind: McpServerKind | undefined,
): number =>
	tools.reduce((total, tool) => {
		const { description, parameters, outputSchema } = mcpToolDeclaration(tool)
		const name = `${mcpToolPrefix(server)}${tool.name}`
		const sample = renderToolSample({
			name,
			description,
			inputSchema: parameters,
			outputSchema: scriptOutputSchema(outputSchema, kind === "HTTP API"),
		})
		return (
			total + utf8.encode(JSON.stringify({ name, jsName: name, description: sample })).byteLength
		)
	}, 0)

export interface McpServerEntry {
	readonly binding: McpServerBinding
	readonly tools: McpServerTools
	readonly authorization?: ToolAuthorization | null
	readonly kind?: McpServerKind
}

export const withinCatalog = (
	servers: ReadonlyArray<McpServerEntry>,
	agentTools: ReadonlyArray<AgentTool> = [],
): ReadonlyArray<McpServerEntry> => {
	let total = 0
	return servers.map((server) => {
		if (server.tools.status !== "listed") {
			return server
		}
		const name = server.binding.name
		const scripted = server.tools.tools.filter(
			(tool) => mcpPermission(agentTools, name, tool)?.permission === "allow",
		)
		const bytes = catalogBytes(name, scripted, server.kind)
		if (total + bytes > MAX_TOOL_CATALOG_BYTES) {
			return {
				...server,
				tools: {
					status: "unavailable",
					reason: `the agent's combined tool catalog is too large: this server's tools would take it past the ${MAX_TOOL_CATALOG_BYTES} bytes a script can start with, after the servers declared before it. Declare fewer or smaller MCP servers on the agent`,
				},
			}
		}
		total += bytes
		return server
	})
}

export interface McpRegistered {
	readonly permissionSource: PermissionSource
	readonly binding: McpServerBinding
	readonly tool: McpToolDescriptor
	readonly names: ToolNames
	readonly permission: Permission
	readonly authorization?: ToolAuthorization | null
}

export const mcpRegistry = (
	servers: ReadonlyArray<McpServerEntry>,
	agentTools: ReadonlyArray<AgentTool> = [],
	existingNames: ReadonlyArray<ToolNames> = [],
) => {
	const offered = servers.flatMap(({ binding, tools, authorization }) => {
		if (tools.status !== "listed") {
			return []
		}
		const prefix = mcpToolPrefix(binding.name)
		return tools.tools.flatMap((tool) => {
			const decision = mcpPermission(agentTools, binding.name, tool)
			return decision === null
				? []
				: [
						{
							binding,
							tool,
							prefix,
							permission: decision.permission,
							permissionSource: decision.source,
							authorization,
						},
					]
		})
	})
	const offeredAs = new Map<string, Map<string, (typeof offered)[number]>>()
	for (const entry of offered) {
		const ofServer = offeredAs.get(entry.prefix) ?? new Map<string, (typeof offered)[number]>()
		offeredAs.set(entry.prefix, ofServer)
		if (!ofServer.has(entry.tool.name)) {
			ofServer.set(entry.tool.name, entry)
		}
	}
	const byName = new Map<string, McpRegistered>()
	for (const names of assignToolNames(
		[
			...offered.map(({ prefix, tool }) => ({ prefix, name: tool.name })),
			...agentTools.flatMap((tool) =>
				tool.type === "custom" ? [{ prefix: "", name: tool.name, kept: true }] : [],
			),
		],
		existingNames,
	)) {
		const entry = offeredAs.get(names.prefix)?.get(names.name)
		if (entry !== undefined) {
			byName.set(names.model, {
				permissionSource: entry.permissionSource,
				binding: entry.binding,
				tool: entry.tool,
				names,
				permission: entry.permission,
				...(entry.authorization === undefined ? {} : { authorization: entry.authorization }),
			})
		}
	}
	const toolOf = (name: string) => {
		const registered = byName.get(name)
		return registered === undefined
			? undefined
			: {
					permissionSource: registered.permissionSource,
					server: registered.binding.name,
					tool: registered.names.public,
					permission: registered.permission,
					...toolDisplay(registered.tool),
					...(registered.authorization === undefined
						? {}
						: { authorization: registered.authorization }),
				}
	}
	return { byName, toolOf }
}

export type McpRegistry = ReturnType<typeof mcpRegistry>

const LEGACY_MODEL_CATALOG_BYTES = 32 * 1024
export const SAVED_CONNECTOR_SEARCH_EXTENSION = "tool-search"
const legacyCatalogBytesExceeded = (registered: McpRegistry["byName"]): boolean => {
	const encoder = new TextEncoder()
	let bytes = 2
	for (const [name, { tool }] of registered) {
		const declaration = {
			name,
			...(tool.title === undefined ? {} : { title: tool.title }),
			description: tool.description,
			parameters: tool.inputSchema,
		}
		bytes += encoder.encode(JSON.stringify(declaration)).byteLength + 1
		if (bytes > LEGACY_MODEL_CATALOG_BYTES) {
			return true
		}
	}
	return false
}

const legacyDescriptionUnavailable: ToolExecutionResult = {
	output: [{ type: "text", text: LEGACY_DESCRIPTION_UNAVAILABLE }],
	isError: true,
}

const offerLegacyTools = (text: string, loaded: Array<string>): ToolExecutionResult => ({
	output: [{ type: "text", text }],
	details: { loaded },
	...(loaded.length === 0 ? {} : { control: { addTools: loaded } }),
})

export const legacyMcpDiscovery = (
	registered: McpRegistry["byName"],
	search: (args: unknown, signal: AbortSignal | undefined) => ReturnType<typeof legacySearchPage>,
	describe: (
		name: string,
		tool: McpRegistered,
		signal: AbortSignal | undefined,
	) => Promise<Schema.JsonObject | undefined>,
	project: SavedConnectorResultProjection,
): Extension => {
	const descriptions = legacyCatalogBytesExceeded(registered)
	const tools: Array<ToolRegistration> = [
		{
			...savedSearchDeclaration(descriptions),
			callers: ["model"],
			replay: "safe",
			execute: async (args, api, context) => {
				const page = await search(args, context.abortSignal)
				if (page === undefined) {
					return {
						output: [{ type: "text", text: "The connector catalog is unavailable." }],
						isError: true,
					}
				}
				if (descriptions) {
					return offerLegacyTools(page.text, [])
				}
				const deferred = new Set((await api.agent(context)).deferred.map(({ name }) => name))
				return offerLegacyTools(page.text, page.names.filter((name) => deferred.has(name)))
			},
		},
	]
	if (descriptions) {
		tools.push({
			...legacyDescribeTool,
			callers: ["model"],
			replay: "safe",
			execute: async (args, api, context) => {
				const name = legacyDescriptionName(args)
				if (name === undefined) {
					return legacyDescriptionUnavailable
				}
				const tool = registered.get(name)
				if (tool === undefined) {
					return legacyDescriptionUnavailable
				}
				const agent = await api.agent(context)
				const definition = await describe(name, tool, context.abortSignal)
				const text = definition === undefined ? undefined : legacyDescriptionText(definition)
				if (text === undefined) {
					return legacyDescriptionUnavailable
				}
				const loaded = agent.deferred.some((entry) => entry.name === name) ? [name] : []
				return offerLegacyTools(text, loaded)
			},
		})
	}
	return {
		name: SAVED_CONNECTOR_SEARCH_EXTENSION,
		tools,
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(request, _api, context) {
					return {
						messages: await projectSavedConnectorMessages(request.messages, project, context.abortSignal),
					}
				},
			}),
			hook(CompactionTask, {
				beforeCompact({ messages }) {
					// The native summarizer reads stored results without the generation hook.
					if (messages.some((message) =>
						message.role === "toolResult" && savedConnectorDiscoveryOf(message) !== undefined,
					)) {
						return { kind: "decline" }
					}
					return undefined
				},
			}),
		],
	}
}

const isJsonObject = Schema.is(Schema.JsonObject)

export type McpDispatch = (
	binding: McpServerBinding,
	tool: McpToolDescriptor,
	args: Schema.JsonObject,
	signal: AbortSignal | undefined,
	authorization?: ToolAuthorization | null,
) => Promise<McpCallOutcome>

export interface McpResultWorkspace {
	readonly admittedTurn: () => number
	readonly acceptsImages: (provider: string, modelId: string) => boolean
	readonly saveFiles: (
		files: ReadonlyArray<ToolResultFile>,
		turn: number,
		taskId: number,
		signal: AbortSignal | undefined,
	) => Promise<boolean>
}

export const mcpExtension = (
	binding: McpServerBinding,
	tools: McpServerTools,
	registry: McpRegistry,
	dispatch: McpDispatch,
	kind: McpServerKind = "MCP server",
	workspace?: McpResultWorkspace,
	scriptDiscoverable = true,
): Extension => {
	const { host } = new URL(binding.url)
	const registrations: Array<ToolRegistration> = []
	const allowsText = kind === "HTTP API"
	for (const [name, { binding: owner, tool, permission }] of registry.byName) {
		if (owner.name !== binding.name) {
			continue
		}
		const { description, parameters, outputSchema } = mcpToolDeclaration(tool)
		registrations.push({
			name,
			description,
			parameters,
			...(outputSchema === undefined
				? {}
				: { structuredOutputSchema: scriptOutputSchema(outputSchema, allowsText) }),
			deferred: true,
			...(scriptDiscoverable && permission === "allow" ? {} : { callers: ["model" as const] }),
			outputLimits: MODEL_TEXT_LIMITS,
			execute: async (args, api, context) => {
				const turn = workspace?.admittedTurn()
				const signal = context.abortSignal
				const approved =
					permission === "ask" && binding.credential_id !== null
						? (actionAuthorization(await api.memo(ACTION_MEMO, context)) ?? null)
						: undefined
				const outcome = await dispatch(
					binding,
					tool,
					isJsonObject(args) ? args : {},
					signal,
					...(approved === undefined ? [] : [approved]),
				)
				if (!outcome.ok) {
					return {
						output: [{ type: "text" as const, text: mcpFailureText(outcome) }],
						isError: true,
						...(outcome.unconfirmed === true ? { details: { [MCP_UNCONFIRMED_KEY]: true } } : {}),
					}
				}
				const structured = isJsonValue(outcome.structuredContent)
					? outcome.structuredContent
					: undefined
				let prepared: Awaited<ReturnType<typeof prepareMcpToolResult>> | undefined
				if (workspace !== undefined && turn !== undefined) {
					// Nested scripts receive their existing typed or schema-less output.
					const input = (await api.getTask(api.taskId, context))?.input
					if (isJsonObject(input) && input["kind"] === "model") {
						const model = (await api.agent(context)).model
						signal?.throwIfAborted()
						prepared = await prepareMcpToolResult(
							outcome,
							{ turn, taskId: api.taskId },
							(files) => workspace.saveFiles(files, turn, api.taskId, signal),
							model !== undefined && workspace.acceptsImages(model.provider, model.modelId),
							fitsModelText,
						)
					}
				}
				const blocks = prepared?.content ?? [...outcome.content]
				const isError = prepared?.isError ?? outcome.isError
				const preface = prepared?.preface ?? []
				const output = boundModelOutput(
					prepared === undefined && blocks.length === 0 && structured !== undefined
						? [{ type: "text" as const, text: JSON.stringify(structured) }]
						: blocks,
					`The result of ${tool.name}`,
					{ preface, ...(prepared?.full === undefined ? {} : { saved: prepared.full }) },
				)
				const value =
					structured === undefined && allowsText
						? output
								.slice(preface.length)
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("\n")
						: structured
				const published = publishedMcpResult(outcome)
				return {
					output,
					isError,
					details: {
						[MCP_PUBLISHED_KEY]: {
							content: published.content.map(({ type, text }) => ({ type, text })),
							...(published.truncated === true ? { truncated: true } : {}),
						},
					},
					...(prepared?.truncated === true
						? {
								diagnostics: [
									{
										severity: "warn" as const,
										code: "truncated",
										message: "The tool result was truncated.",
									},
								],
							}
						: {}),
					// Pi uses the validated branch of the script's result schema, including text.
					...(!isError && outputSchema !== undefined && value !== undefined
						? { structuredOutput: value }
						: {}),
				}
			},
		})
	}
	return {
		name: `${MCP_EXTENSION_PREFIX}${binding.name}`,
		namespace: {
			name: binding.name,
			description:
				tools.status === "listed"
					? `${kind} at ${host}.`
					: `${kind} at ${host}. Its tools are not available: ${tools.reason}.`,
		},
		tools: registrations,
	}
}
