import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	ToolCall,
	ToolResultMessage,
} from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { CompactionTask, GenerationTask, hook } from "@earendil-works/pi-durable"
import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable"
import type * as Schema from "effect/Schema"
import type { ConnectorDiscovery } from "../Harness/ConnectorCall.ts"
import { mcpPermission } from "../Pi/PiActions.ts"
import type { McpRegistered, McpRegistry } from "../Pi/PiMcp.ts"
import { withMcpDeadline } from "../Pi/PiMcpTypes.ts"
import { schemaFault } from "../Pi/PiSchemaFault.ts"
import type { AgentTool, McpServerBinding } from "../Protocol/Connectors.ts"
import type { ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import {
	LEGACY_DESCRIPTION_UNAVAILABLE,
	LEGACY_DISCLOSURE_UNAVAILABLE,
	legacyConnectorName,
	legacyDescribeTool,
	legacyDescriptionName,
	legacyDescriptionText,
	legacySearchPage,
	savedSearchCatalog,
	savedSearchDeclaration,
} from "./Catalog.ts"
import type { LegacyConnectorDiscovery } from "./Catalog.ts"

export const SAVED_CONNECTOR_SEARCH_EXTENSION = "tool-search"

const LEGACY_MODEL_CATALOG_BYTES = 32 * 1024

export type SavedConnectorResultProjection = (
	message: ToolResultMessage,
	call: ToolCall | undefined,
	signal?: AbortSignal,
) => Promise<ToolResultMessage>

const savedConnectorDiscoveryOf = (
	message: ToolResultMessage,
): LegacyConnectorDiscovery | undefined => {
	const discovery = legacyConnectorName(message.toolName)
	const [content] = message.content
	const { details } = message
	// Both legacy reads saved a JSON result and their native loader's list of tool names.
	return discovery !== undefined &&
		!message.isError &&
		content?.type === "text" &&
		content.text.startsWith(discovery === "search" ? '{"items":' : '{"name":') &&
		typeof details === "object" &&
		details !== null &&
		"loaded" in details &&
		Array.isArray(details.loaded)
		? discovery
		: undefined
}

const projectSavedConnectorResult = async (
	message: ToolResultMessage,
	call: ToolCall | undefined,
	read: (call: ToolCall, name: LegacyConnectorDiscovery) => Promise<string | undefined>,
): Promise<ToolResultMessage> => {
	const discovery = savedConnectorDiscoveryOf(message)
	const [content] = message.content
	if (discovery === undefined) {
		return message
	}
	if (
		call?.id === message.toolCallId &&
		call.name === message.toolName &&
		message.content.length === 1 &&
		content?.type === "text" &&
		(await read(call, discovery)) === content.text
	) {
		return message
	}
	return {
		role: "toolResult",
		toolCallId: message.toolCallId,
		toolName: message.toolName,
		content: [{ type: "text", text: LEGACY_DISCLOSURE_UNAVAILABLE }],
		isError: true,
		timestamp: message.timestamp,
	}
}

export const withholdSavedConnectorResult: SavedConnectorResultProjection = (message, call) =>
	projectSavedConnectorResult(message, call, async () => undefined)

const projectSavedConnectorMessages = async (
	messages: ReadonlyArray<Message>,
	project: SavedConnectorResultProjection,
	signal?: AbortSignal,
): Promise<ReadonlyArray<Message>> => {
	// One admitted input starts the pending turn. Earlier history is already published.
	const first = messages.findLastIndex(({ role }) => role === "user") + 1
	const calls = new Map<string, ToolCall>()
	const result = messages.slice(0, first)
	for (const message of messages.slice(first)) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall" && legacyConnectorName(block.name) !== undefined) {
					calls.set(block.id, block)
				}
			}
		}
		result.push(
			message.role === "toolResult" && legacyConnectorName(message.toolName) !== undefined
				? await project(message, calls.get(message.toolCallId), signal)
				: message,
		)
	}
	return result
}

export const projectSavedToolResult = (
	project: SavedConnectorResultProjection | undefined,
	message: ToolResultMessage,
	call: ToolCall | undefined,
	signal?: AbortSignal,
): Promise<ToolResultMessage> | ToolResultMessage =>
	project === undefined || legacyConnectorName(message.toolName) === undefined
		? message
		: project(message, call, signal)

export const savedCatalogProjectionFor = (
	mcp:
		| {
				readonly legacyDiscovery?: (turn: number) => boolean
				readonly savedCatalogProjection?: (turn: number) => SavedConnectorResultProjection
		  }
		| undefined,
	isCurrentOperation: boolean,
	turn: number,
): SavedConnectorResultProjection =>
	isCurrentOperation && mcp?.legacyDiscovery?.(turn) === true
		? (mcp.savedCatalogProjection?.(turn) ?? withholdSavedConnectorResult)
		: withholdSavedConnectorResult

export const takeLegacySearchExtension = (extensions: ReadonlyArray<Extension>) => {
	const legacy = extensions.find(({ name }) => name === SAVED_CONNECTOR_SEARCH_EXTENSION)
	return {
		legacy,
		rest:
			legacy === undefined ? extensions : extensions.filter((extension) => extension !== legacy),
	}
}

export const uninstallLegacySearchExtension = (registry: {
	readonly snapshot: () => { readonly extension: (name: string) => Extension | undefined }
	readonly uninstall: (extension: Extension) => void
}): void => {
	const legacy = registry.snapshot().extension(SAVED_CONNECTOR_SEARCH_EXTENSION)
	if (legacy !== undefined) {
		registry.uninstall(legacy)
	}
}

const compactionDeclined = (model: Model<Api>): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "error",
	errorMessage: "The saved turn cannot compact its connector history.",
	timestamp: Date.now(),
})

// Pi's native compaction uses completeSimple, including after restoring a selected checkpoint.
export const deferSavedTurnCompaction = <M extends MutableModels>(
	models: M,
	savedTurn: () => boolean,
): M => ({
	...models,
	completeSimple: (model, context, options) =>
		savedTurn()
			? Promise.resolve(compactionDeclined(model))
			: models.completeSimple(model, context, options),
})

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

const legacyMcpDiscovery = (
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
				return offerLegacyTools(
					page.text,
					page.names.filter((name) => deferred.has(name)),
				)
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
						messages: await projectSavedConnectorMessages(
							request.messages,
							project,
							context.abortSignal,
						),
					}
				},
			}),
			hook(CompactionTask, {
				beforeCompact() {
					// The native summarizer reads stored results without the generation hook.
					return { kind: "decline" }
				},
			}),
		],
	}
}

export const createPiLegacyMcpSupport = (options: {
	readonly brought: () =>
		| {
				readonly turn: number
				readonly toolDiscovery?: 2
				readonly servers: ReadonlyArray<McpServerBinding>
		  }
		| undefined
	readonly servers: () => ReadonlyArray<McpServerBinding>
	readonly admittedTurn: () => number
	readonly agentTools: () => ReadonlyArray<AgentTool>
	readonly refusal: (
		binding: McpServerBinding,
		turn: number,
		signal: AbortSignal | undefined,
	) => string | undefined
	readonly authorizationOf: (binding: McpServerBinding) => ToolAuthorization | null | undefined
	readonly vaultAuthorization:
		| ((
				vaultId: string,
				credentialId: string,
				signal: AbortSignal | undefined,
		  ) => Promise<string | null>)
		| undefined
	readonly registry: () => McpRegistry
	readonly managedCatalog: () => {
		readonly tools: ReadonlyArray<{
			readonly name: string
			readonly title?: string
			readonly description?: string
			readonly server: string
		}>
		readonly connections: ReadonlyArray<ConnectorDiscovery>
	}
}) => {
	const legacyDiscovery = (turn: number): boolean => {
		const admission = options.brought()
		return (
			admission?.turn === turn &&
			admission.toolDiscovery === undefined &&
			admission.servers.length > 0 &&
			options.admittedTurn() === turn
		)
	}

	const legacyAuthority = async (
		turn: number,
		binding: McpServerBinding,
		authorization: ToolAuthorization | null | undefined,
		signal: AbortSignal | undefined,
	): Promise<boolean> => {
		const admitted = () =>
			legacyDiscovery(turn) && options.refusal(binding, turn, signal) === undefined
		if (!admitted()) {
			return false
		}
		const { vault_id, credential_id } = binding
		if (credential_id === null) {
			return true
		}
		const authorize = options.vaultAuthorization
		if (
			vault_id === null ||
			authorize === undefined ||
			authorization === null ||
			authorization === undefined
		) {
			return false
		}
		const generation = await withMcpDeadline(
			(deadline) => authorize(vault_id, credential_id, deadline),
			signal,
		)
		return generation === authorization.generation && admitted()
	}

	const describeLegacyTool = async (
		turn: number,
		name: string,
		{ binding, tool, authorization }: McpRegistered,
		signal: AbortSignal | undefined,
	): Promise<Schema.JsonObject | undefined> => {
		if (
			schemaFault(tool.inputSchema) !== null ||
			!(await legacyAuthority(turn, binding, authorization, signal)) ||
			mcpPermission(options.agentTools(), binding.name, tool) === null
		) {
			return undefined
		}
		return {
			name,
			input_schema: tool.inputSchema,
			...(tool.outputSchema !== undefined && schemaFault(tool.outputSchema) === null
				? { output_schema: tool.outputSchema }
				: {}),
		}
	}

	const legacySearchableServers = async (turn: number, signal?: AbortSignal) => {
		const allowed = await Promise.all(
			options
				.servers()
				.map(async (binding) =>
					(await legacyAuthority(turn, binding, options.authorizationOf(binding), signal))
						? binding.name
						: undefined,
				),
		)
		return new Set(allowed.filter((name) => name !== undefined))
	}

	const searchLegacyTool = async (turn: number, args: unknown, signal?: AbortSignal) => {
		const { tools, connections } = options.managedCatalog()
		const allowed = await legacySearchableServers(turn, signal)
		const page = await legacySearchPage(savedSearchCatalog(tools, connections, allowed), args)
		signal?.throwIfAborted()
		return legacyDiscovery(turn) ? page : undefined
	}

	const savedCatalogProjection =
		(turn: number): SavedConnectorResultProjection =>
		(message, call, signal) =>
			projectSavedConnectorResult(message, call, async (submitted, discovery) => {
				signal?.throwIfAborted()
				if (!legacyDiscovery(turn)) {
					return undefined
				}
				try {
					if (discovery === "search") {
						return (await searchLegacyTool(turn, submitted.arguments, signal))?.text
					}
					const name = legacyDescriptionName(submitted.arguments)
					const tool = name === undefined ? undefined : options.registry().byName.get(name)
					const definition =
						name === undefined || tool === undefined
							? undefined
							: await describeLegacyTool(turn, name, tool, signal)
					return definition === undefined ? undefined : legacyDescriptionText(definition)
				} catch {
					signal?.throwIfAborted()
					return undefined
				}
			})

	return {
		legacyDiscovery,
		legacySearchableServers,
		savedCatalogProjection,
		legacyDescribe: (turn: number, name: string, signal: AbortSignal) => {
			const registered = options.registry().byName.get(name)
			return registered === undefined
				? Promise.resolve(undefined)
				: describeLegacyTool(turn, name, registered, signal)
		},
		extensionForTurn: (turn: number, discoveredCount: number): Extension | undefined =>
			discoveredCount > 0 && legacyDiscovery(turn)
				? legacyMcpDiscovery(
						options.registry().byName,
						(args, signal) => searchLegacyTool(turn, args, signal),
						(name, tool, signal) => describeLegacyTool(turn, name, tool, signal),
						savedCatalogProjection(turn),
					)
				: undefined,
	}
}
