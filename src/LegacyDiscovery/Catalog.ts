import {
	MAX_MCP_SERVER_NAME_LENGTH,
	MAX_MCP_SERVERS,
	MAX_OPENAPI_TOOLSETS,
} from "../Protocol/ProtocolSchemas.ts"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { toolParameters } from "../Workspace/Tools.ts"
import type { ConnectorCatalog } from "../Harness/ConnectorCall.ts"

const DescriptionInput = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(192)),
})
const Search = Schema.Struct({
	query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))),
	offset: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
	),
})
const decodeSearch = Schema.decodeUnknownOption(Search)
const decodeDescription = Schema.decodeUnknownOption(DescriptionInput)

export const legacyDescribeTool = {
	name: "mcp__describe_tool",
	description: "Read the exact JSON input schema for a connector tool named by tool_search.",
	parameters: toolParameters(DescriptionInput),
}
export const LEGACY_DESCRIPTION_UNAVAILABLE = "The exact tool schema is unavailable or too large."
const searchDescription =
	"Find an enabled MCP tool or OpenAPI operation by name or purpose. Results are ranked best first, and a server name lists that server's tools. Read connector catalog status, where an unavailable connection says why, and pass nextOffset as offset for more matches."

export type LegacyConnectorDiscovery = "search" | "describe"
export type SavedConnectorDiscovery = LegacyConnectorDiscovery | "ambiguous"

export const legacyConnectorName = (name: string): LegacyConnectorDiscovery | undefined => {
	switch (name) {
		case "tool_search":
			return "search"
		case legacyDescribeTool.name:
			return "describe"
	}
}

export const LEGACY_DISCLOSURE_UNAVAILABLE =
	"The connector catalog changed before this result could be shared."

const searchParameters = toolParameters(Search)
export const savedSearchDeclaration = (descriptions: boolean) => ({
	name: "tool_search",
	description: descriptions
		? `${searchDescription} Pass an exact name to mcp__describe_tool for its schema.`
		: searchDescription,
	parameters: searchParameters,
})
const equalJson = Schema.toEquivalence(Schema.JsonObject)
const isJsonObject = Schema.is(Schema.JsonObject)
const sameParameters = (a: unknown, b: unknown) =>
	isJsonObject(a) && isJsonObject(b) && equalJson(a, b)

export const legacyConnectorDeclarations = (
	tools: ReadonlyArray<{
		readonly name: string
		readonly description: string
		readonly parameters: unknown
	}>,
): ReadonlyMap<string, SavedConnectorDiscovery> => {
	const declarations = new Map<string, SavedConnectorDiscovery>()
	for (const name of ["tool_search", legacyDescribeTool.name]) {
		const matches = tools.filter((tool) => tool.name === name)
		const describe = name === legacyDescribeTool.name
		const canonical = matches.some(({ description, parameters }) =>
			describe
				? description === legacyDescribeTool.description &&
					sameParameters(parameters, legacyDescribeTool.parameters)
				: (description === searchDescription ||
						description ===
							`${searchDescription} Pass an exact name to mcp__describe_tool for its schema.`) &&
					sameParameters(parameters, searchParameters),
		)
		if (canonical) {
			declarations.set(name, matches.length > 1 ? "ambiguous" : describe ? "describe" : "search")
		}
	}
	return declarations
}

const encoder = new TextEncoder()

export const legacyDescriptionName = (input: unknown): string | undefined =>
	Option.getOrUndefined(decodeDescription(input))?.name

export const legacyDescriptionText = (definition: Schema.JsonObject): string | undefined => {
	const text = JSON.stringify(definition)
	return encoder.encode(text).byteLength <= MAX_TOOL_RESULT_TEXT_LENGTH ? text : undefined
}

export const savedSearchCatalog = (
	tools: ReadonlyArray<ConnectorCatalog["tools"][number] & { readonly server: string }>,
	connections: ConnectorCatalog["connections"],
	allowed: ReadonlySet<string>,
): ConnectorCatalog => ({
	tools: tools.filter(({ server }) => allowed.has(server)),
	connections: connections.map((connection) =>
		connection.status === "listed" && !allowed.has(connection.name)
			? {
					name: connection.name,
					status: "unavailable",
					reason: "The current connection no longer authorizes this lookup.",
				}
			: connection,
	),
})

export const legacySearchPage = async (catalog: ConnectorCatalog, input: unknown) => {
	const parsed = Option.getOrUndefined(decodeSearch(input))
	if (parsed === undefined || parsed.query.trim() === "") {
		return undefined
	}
	const { query, limit = 8, offset = 0 } = parsed
	const { searchLegacyConnectors } = await import("./Search.ts")
	const page = searchLegacyConnectors(catalog.tools, query, offset, limit)
	const connections = catalog.connections
		.slice(0, MAX_MCP_SERVERS + MAX_OPENAPI_TOOLSETS)
		.map(({ name, status, reason }) => ({
			name: truncateText(name, MAX_MCP_SERVER_NAME_LENGTH),
			status,
			...(status === "unavailable" && reason !== undefined
				? { reason: truncateText(reason, 300) }
				: {}),
		}))
	const items: Array<{ name: string; description: string }> = []
	const result = {
		items,
		connections,
		...(page.total === 0
			? {
					message:
						"No matching tools found. Search with one or two keywords from the tool's purpose, or a server name to list its tools.",
				}
			: {}),
	}
	let bytes = encoder.encode(
		JSON.stringify({ ...result, nextOffset: Number.MAX_SAFE_INTEGER }),
	).byteLength
	for (const tool of page.items) {
		const item = { name: tool.name, description: truncateText(tool.description?.trim() ?? "", 256) }
		const itemBytes = encoder.encode(JSON.stringify(item)).byteLength + (items.length === 0 ? 0 : 1)
		if (bytes + itemBytes > MAX_TOOL_RESULT_TEXT_LENGTH) {
			break
		}
		items.push(item)
		bytes += itemBytes
	}
	const next = offset + items.length
	return {
		text: JSON.stringify({ ...result, nextOffset: next < page.total ? next : null }),
		names: items.map(({ name }) => name),
	}
}
