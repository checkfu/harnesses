import { MAX_AGENT_TOOLS_TEXT_LENGTH } from "../Protocol/Connectors.ts"
import { OpenApiBaseUrl, OpenApiOperation } from "../Protocol/ProtocolSchemas.ts"
import type * as JsonSchema from "effect/JsonSchema"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

export const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch"] as const

export const MAX_TOOL_NAME_LENGTH = 64

const OpenApiImportReason = Schema.Literals([
	"not_json",
	"too_large",
	"too_deep",
	"unsupported_version",
	"remote_reference",
	"invalid_document",
	"too_many_operations",
	"too_many_definitions",
	"compiled_too_large",
])

export class OpenApiImportError extends Schema.TaggedError<
	OpenApiImportError,
	{ readonly brand: unique symbol }
>()("OpenApiImportError", {
	reason: OpenApiImportReason,
	message: Schema.String,
}) {}

export const OpenApiImported = Schema.Struct({
	base_url: Schema.optionalKey(OpenApiBaseUrl),
	operations: Schema.Array(OpenApiOperation),
	skipped: Schema.Array(
		Schema.Struct({ method: Schema.String, path: Schema.String, reason: Schema.String }),
	),
})
export type OpenApiImported = typeof OpenApiImported.Type

export const OpenApiImportOptions = Schema.Struct({
	base_url: Schema.optionalKey(OpenApiBaseUrl),
})
export type OpenApiImportOptions = typeof OpenApiImportOptions.Type

// The import runs in the harness Worker, which owns the schema compiler, and
// answers the API Worker with plain data.
export const OpenApiImportOutcome = Schema.Union([
	Schema.TaggedStruct("imported", { imported: OpenApiImported }),
	Schema.TaggedStruct("refused", { reason: OpenApiImportReason, message: Schema.String }),
])

export class OpenApiRequestError extends Schema.TaggedError<
	OpenApiRequestError,
	{ readonly brand: unique symbol }
>()("OpenApiRequestError", {
	reason: Schema.Literals([
		"invalid_arguments",
		"missing_argument",
		"unsupported_value",
		"unsafe_path",
		"invalid_base_url",
	]),
	message: Schema.String,
	parameter: Schema.optionalKey(Schema.String),
}) {}

export interface OpenApiLimits {
	readonly maxDocumentLength: number
	readonly maxNodes: number
	readonly maxDepth: number
	readonly maxOperations: number
	readonly maxCompiledLength: number
	readonly maxDescriptionLength: number
	readonly maxSchemaDescriptionLength: number
	readonly maxDefinitionsPerTool: number
}

export const DEFAULT_OPENAPI_LIMITS: OpenApiLimits = {
	maxDocumentLength: 16 * 1024 * 1024,
	maxNodes: 4_000_000,
	maxDepth: 128,
	maxOperations: 256,
	maxCompiledLength: MAX_AGENT_TOOLS_TEXT_LENGTH,
	maxDescriptionLength: 1024,
	maxSchemaDescriptionLength: 512,
	maxDefinitionsPerTool: 64,
}

export const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export const isJsonArray = (value: Schema.Json | undefined): value is Schema.JsonArray =>
	Array.isArray(value)

export const isSchemaObject = (value: unknown): value is JsonSchema.JsonSchema =>
	Predicate.isObject(value)

export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u

export const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
])

export const TRANSPORT_HEADERS: ReadonlySet<string> = new Set([
	"host",
	"content-length",
	"content-type",
	"transfer-encoding",
	"connection",
	"accept",
	"accept-encoding",
	"range",
	"if-range",
	"forwarded",
	"x-forwarded-host",
	"x-forwarded-for",
	"x-forwarded-proto",
	"x-real-ip",
])
