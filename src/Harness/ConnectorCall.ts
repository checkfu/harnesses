import * as Schema from "effect/Schema"
import { toolParameters } from "../Workspace/Tools.ts"
import type { McpServerErrorType } from "./TurnContract.ts"
import type { WorkspaceTool } from "../Workspace/Tools.ts"

const CallableName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(192))
const ExactCall = Schema.Struct({ name: CallableName, arguments: Schema.JsonObject })

export const decodeConnectorCall = Schema.decodeUnknownOption(ExactCall)

export const connectorCallTool: WorkspaceTool = {
	name: "mcp__call_tool",
	description:
		"Call the exact connector tool with arguments that match its schema from a codemode script's describeTool(name).",
	parameters: toolParameters(ExactCall),
}

export interface ConnectorDiscovery {
	readonly name: string
	readonly status: "listed" | "empty" | "unavailable"
	readonly reason?: string
	readonly error_type?: McpServerErrorType
}

export interface ConnectorEntry {
	readonly name: string
	readonly title?: string
	readonly description?: string
}

export interface ConnectorCatalog {
	readonly tools: ReadonlyArray<ConnectorEntry>
	readonly connections: ReadonlyArray<ConnectorDiscovery>
}

const encoder = new TextEncoder()

const MODEL_CATALOG_BYTES = 32 * 1024

export const largeConnectorCatalog = (declarations: ReadonlyArray<ConnectorEntry>): boolean => {
	let bytes = 2
	for (const declaration of declarations) {
		bytes += encoder.encode(JSON.stringify(declaration)).byteLength + 1
		if (bytes > MODEL_CATALOG_BYTES) {
			return true
		}
	}
	return false
}
