import { searchToolCatalog } from "@checkfu/integrations/tool-catalog"
import type { ToolCatalogEntry } from "@checkfu/integrations/tool-catalog"
import {
	MAX_MCP_SERVER_NAME_LENGTH,
	MAX_MCP_SERVERS,
	MAX_OPENAPI_TOOLSETS,
} from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { toolParameters } from "../Workspace/Tools.ts"
import type { McpServerErrorType } from "./TurnContract.ts"
import type { WorkspaceTool } from "../Workspace/Tools.ts"

const Search = Schema.Struct({
	query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))),
	offset: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
	),
})
const decodeSearch = Schema.decodeUnknownOption(Search)
const CallableName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(192))
const ExactTool = Schema.Struct({ name: CallableName })
const ExactCall = Schema.Struct({ name: CallableName, arguments: Schema.JsonObject })

export const decodeConnectorTool = Schema.decodeUnknownOption(ExactTool)
export const decodeConnectorCall = Schema.decodeUnknownOption(ExactCall)
export const CONNECTOR_DEFINITION_UNAVAILABLE = "The exact tool schema is unavailable or too large."

export const connectorSearchExtensionName = "tool-search"
export const connectorSearchTool: WorkspaceTool = {
	name: "tool_search",
	description:
		"Find an enabled MCP tool or OpenAPI operation by name or purpose. Results are ranked best first, and a server name lists that server's tools. Read connector catalog status, where an unavailable connection says why, and pass nextOffset as offset for more matches.",
	parameters: toolParameters(Search),
}

export const connectorDefinitionTool: WorkspaceTool = {
	name: "mcp__describe_tool",
	description: "Read the exact JSON input schema for a connector tool named by tool_search.",
	parameters: toolParameters(ExactTool),
}

export const connectorCallTool: WorkspaceTool = {
	name: "mcp__call_tool",
	description:
		"Call the exact connector tool with arguments that match its schema from mcp__describe_tool.",
	parameters: toolParameters(ExactCall),
}

export const connectorSearchWithSchema: WorkspaceTool = {
	...connectorSearchTool,
	description: `${connectorSearchTool.description} Pass an exact name to mcp__describe_tool for its schema.`,
}

export interface ConnectorDefinition {
	readonly name: string
	readonly input_schema: Schema.JsonObject
	readonly output_schema?: Schema.JsonObject
}

export interface ConnectorDiscovery {
	readonly name: string
	readonly status: "listed" | "empty" | "unavailable"
	readonly reason?: string
	readonly error_type?: McpServerErrorType
}

const MAX_CONNECTION_REASON_LENGTH = 300
const NO_MATCHES =
	"No matching tools found. Search with one or two keywords from the tool's purpose, or a server name to list its tools."

export interface ConnectorCatalog {
	readonly tools: ReadonlyArray<ToolCatalogEntry>
	readonly connections: ReadonlyArray<ConnectorDiscovery>
	readonly canDescribe?: boolean
}

const encoder = new TextEncoder()

const MODEL_CATALOG_BYTES = 32 * 1024

export const largeConnectorCatalog = (declarations: ReadonlyArray<ToolCatalogEntry>): boolean => {
	let bytes = 2
	for (const declaration of declarations) {
		bytes += encoder.encode(JSON.stringify(declaration)).byteLength + 1
		if (bytes > MODEL_CATALOG_BYTES) {
			return true
		}
	}
	return false
}

export const connectorDefinitionText = (definition: ConnectorDefinition): string | undefined => {
	const text = JSON.stringify(definition)
	return encoder.encode(text).byteLength <= MAX_TOOL_RESULT_TEXT_LENGTH ? text : undefined
}

export const parseConnectorSearch = (input: unknown) => {
	const parsed = decodeSearch(input)
	return Option.isNone(parsed) || parsed.value.query.trim() === "" ? undefined : parsed.value
}

export const searchConnectors = (
	catalog: ConnectorCatalog,
	{ query, limit = 8, offset = 0 }: typeof Search.Type,
) => {
	const page = searchToolCatalog(catalog.tools, query, { offset, limit, match: "ranked" })
	const connections = catalog.connections
		.slice(0, MAX_MCP_SERVERS + MAX_OPENAPI_TOOLSETS)
		.map(({ name, status, reason }) => ({
			name: truncateText(name, MAX_MCP_SERVER_NAME_LENGTH),
			status,
			...(status === "unavailable" && reason !== undefined
				? { reason: truncateText(reason, MAX_CONNECTION_REASON_LENGTH) }
				: {}),
		}))
	const items: Array<{ name: string; description: string }> = []
	const result = {
		items,
		connections,
		...(page.total === 0 ? { message: NO_MATCHES } : {}),
		nextOffset: Number.MAX_SAFE_INTEGER as number | null,
	}
	let bytes = encoder.encode(JSON.stringify(result)).byteLength
	for (const tool of page.items) {
		const item = {
			name: tool.name,
			description: truncateText(tool.description?.trim() ?? "", 256),
		}
		const itemBytes = encoder.encode(JSON.stringify(item)).byteLength + (items.length === 0 ? 0 : 1)
		if (bytes + itemBytes > MAX_TOOL_RESULT_TEXT_LENGTH) {
			break
		}
		items.push(item)
		bytes += itemBytes
	}
	const next = offset + items.length
	result.nextOffset = next < page.total ? next : null
	return { text: JSON.stringify(result), names: items.map(({ name }) => name) }
}
