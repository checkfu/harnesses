import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations"
import type * as Schema from "effect/Schema"
import { schemaFault } from "./PiSchemaFault.ts"

const TEXT_OUTPUT: Schema.JsonObject = { type: "string" }

export const scriptOutputSchema = (
	schema: Schema.JsonObject | undefined,
	allowsText: boolean | undefined,
): Schema.JsonObject => {
	if (schema === undefined) {
		return TEXT_OUTPUT
	}
	if (allowsText !== true) {
		return schema
	}
	const fields: Readonly<Record<string, Schema.Json>> = schema
	// The typed branch is a schema resource so its local references keep resolving within it.
	return {
		anyOf: [{ $id: "https://schema.checkfu.invalid/openapi-output", ...fields }, TEXT_OUTPUT],
	}
}

export const customToolFaults = (
	tools: ReadonlyArray<{ readonly name: string; readonly input_schema: Schema.JsonObject }>,
	taken: ReadonlyArray<string>,
): ReadonlyArray<string | null> => {
	const spelled = new Map(taken.map((name) => [toCodemodeIdentifier(name), name]))
	return tools.map((tool) => {
		const script = toCodemodeIdentifier(tool.name)
		const other = spelled.get(script)
		if (other !== undefined) {
			return `a script would call it "${script}", which is what it calls "${other}"`
		}
		if (script.startsWith("mcp__")) {
			return `a script would call it "${script}", and names beginning "mcp__" are MCP tools'`
		}
		spelled.set(script, tool.name)
		const fault = schemaFault(tool.input_schema)
		return fault === null ? null : `its input_schema is not usable: ${fault}`
	})
}
