import type * as Schema from "effect/Schema"

const childSchemas = new Set([
	"additionalItems",
	"additionalProperties",
	"allOf",
	"anyOf",
	"contains",
	"contentSchema",
	"else",
	"if",
	"items",
	"not",
	"oneOf",
	"prefixItems",
	"propertyNames",
	"then",
	"unevaluatedItems",
	"unevaluatedProperties",
])

const schemaMaps = new Set([
	"$defs",
	"definitions",
	"dependencies",
	"dependentSchemas",
	"patternProperties",
	"properties",
])

const isObject = (value: Schema.Json): value is Schema.JsonObject =>
	value !== null && typeof value === "object" && !Array.isArray(value)

const isList = (value: Schema.Json | undefined): value is ReadonlyArray<Schema.Json> =>
	Array.isArray(value)

const normalize = (value: Schema.Json): Schema.Json =>
	isObject(value) ? antigravityToolSchema(value) : isList(value) ? value.map(normalize) : value

// The Antigravity SDK decodes each type as a string. Offer an equivalent union
// while preserving the original schema used to validate the tool call.
export const antigravityToolSchema = (schema: Schema.JsonObject): Schema.JsonObject => {
	const normalized = Object.fromEntries(
		Object.entries(schema).map(([key, value]) => [
			key,
			childSchemas.has(key)
				? normalize(value)
				: schemaMaps.has(key) && isObject(value)
					? Object.fromEntries(
							Object.entries(value).map(([name, child]) => [name, normalize(child)]),
						)
					: value,
		]),
	)
	const { type, ...constraints } = normalized
	if (!isList(type)) {
		return normalized
	}
	const union = { anyOf: type.map((entry) => ({ type: entry })) }
	return constraints["anyOf"] === undefined
		? { ...constraints, ...union }
		: {
				...constraints,
				allOf: [...(isList(constraints["allOf"]) ? constraints["allOf"] : []), union],
			}
}
