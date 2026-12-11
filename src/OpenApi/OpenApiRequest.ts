import type { OpenApiOperation, OpenApiParameter } from "../Protocol/ProtocolSchemas.ts"
import * as Effect from "effect/Effect"
import * as HashSet from "effect/HashSet"
import * as JsonPointer from "effect/JsonPointer"
import type * as Schema from "effect/Schema"
import {
	CREDENTIAL_HEADERS,
	DEFAULT_OPENAPI_LIMITS,
	HEADER_NAME,
	OpenApiRequestError,
	TRANSPORT_HEADERS,
	isJsonArray,
	isJsonObject,
} from "./OpenApiTypes.ts"
import { isOpenApiBaseUrl, openApiBasePath } from "./OpenApiUrl.ts"

export interface OpenApiHttpRequest {
	readonly method: string
	readonly url: string
	readonly headers: ReadonlyArray<readonly [string, string]>
	readonly body?: string
}

type Failure = OpenApiRequestError
type Json = Schema.Json | undefined

const fail = (reason: OpenApiRequestError["reason"], message: string, parameter?: string) =>
	Effect.fail(
		new OpenApiRequestError({
			reason,
			message,
			...(parameter === undefined ? {} : { parameter }),
		}),
	)

const own = (record: Schema.JsonObject, key: string): Json =>
	Object.hasOwn(record, key) ? record[key] : undefined

const absent = (value: Json, spec: OpenApiParameter | undefined): boolean =>
	value === undefined || (value === null && spec?.style !== "json")

const wellFormed = (text: string, parameter: string): Effect.Effect<string, Failure> =>
	text.isWellFormed()
		? Effect.succeed(text)
		: fail("unsupported_value", `"${parameter}" holds text that is not valid Unicode.`, parameter)

const scalar = (value: Json, parameter: string): Effect.Effect<string, Failure> =>
	typeof value === "string" ||
	typeof value === "boolean" ||
	(typeof value === "number" && Number.isFinite(value))
		? wellFormed(String(value), parameter)
		: fail("unsupported_value", `"${parameter}" takes text, numbers or booleans.`, parameter)

const scalars = (value: Json, parameter: string): Effect.Effect<Array<string>, Failure> =>
	isJsonArray(value)
		? Effect.forEach(value, (item) => scalar(item, parameter))
		: Effect.map(scalar(value, parameter), (item) => [item])

const serialized = (spec: OpenApiParameter, value: Json): Effect.Effect<Array<string>, Failure> =>
	spec.style === "json"
		? Effect.map(wellFormed(JSON.stringify(value), spec.name), (text) => [text])
		: scalars(value, spec.name)

const group = (
	args: Schema.JsonObject,
	key: string,
	declared: ReadonlyArray<OpenApiParameter>,
): Effect.Effect<Schema.JsonObject, Failure> => {
	const value = own(args, key)
	if (value === undefined) {
		return Effect.succeed({})
	}
	if (!isJsonObject(value)) {
		return fail("invalid_arguments", `"${key}" must be an object.`)
	}
	const unknown = Object.keys(value).find((name) => !declared.some((spec) => spec.name === name))
	return unknown === undefined
		? Effect.succeed(value)
		: fail(
				"invalid_arguments",
				`"${unknown}" is not one of this tool's ${key} parameters.`,
				unknown,
			)
}

const queryPairs = (
	spec: OpenApiParameter,
	value: Json,
): Effect.Effect<ReadonlyArray<readonly [string, string]>, Failure> =>
	Effect.gen(function* () {
		const key = yield* wellFormed(spec.name, spec.name)
		if (spec.style === "json") {
			return [[key, encodeURIComponent(yield* wellFormed(JSON.stringify(value), spec.name))]]
		}
		if (isJsonObject(value)) {
			const members = yield* Effect.forEach(Object.entries(value), ([name, member]) =>
				Effect.zip(wellFormed(name, spec.name), scalar(member, spec.name)),
			)
			if (spec.style === "deepObject") {
				return members.map(([name, text]) => [`${key}[${name}]`, encodeURIComponent(text)] as const)
			}
			if (spec.style !== "form") {
				return yield* fail(
					"unsupported_value",
					`"${spec.name}" does not take an object.`,
					spec.name,
				)
			}
			return spec.explode
				? members.map(([name, text]) => [name, encodeURIComponent(text)] as const)
				: [[key, members.flat().map(encodeURIComponent).join(",")]]
		}
		if (spec.style === "deepObject") {
			return yield* fail("unsupported_value", `"${spec.name}" takes an object.`, spec.name)
		}
		const values = (yield* scalars(value, spec.name)).map(encodeURIComponent)
		if (!isJsonArray(value) || spec.explode) {
			return values.map((text) => [key, text] as const)
		}
		const separator =
			spec.style === "spaceDelimited" ? "%20" : spec.style === "pipeDelimited" ? "%7C" : ","
		return [[key, values.join(separator)]]
	})

const schemaChild = (value: Json, name: string): Json =>
	isJsonObject(value) ? own(value, name) : undefined

const isQueryScalar = (value: Json): value is string | number | boolean =>
	typeof value === "string" ||
	typeof value === "boolean" ||
	(typeof value === "number" && Number.isFinite(value))

// A query parameter whose schema allows exactly one scalar value keeps that value on the wire.
const fixedQueryValue = (schema: Json): string | number | boolean | undefined => {
	const constant = schemaChild(schema, "const")
	if (isQueryScalar(constant)) {
		return constant
	}
	const values = schemaChild(schema, "enum")
	return isJsonArray(values) && values.length === 1 && isQueryScalar(values[0])
		? values[0]
		: undefined
}

const startsSchemaResource = (schema: Json): boolean => {
	const id = schemaChild(schema, "$id")
	return typeof id === "string" && id !== "" && id !== "#"
}

const resolveLocalReference = (root: Schema.JsonObject, ref: string): Json => {
	const tokens = JsonPointer.parseUriFragment(ref)
	if (tokens === undefined) {
		return undefined
	}

	let schema: Json = root
	for (const token of tokens) {
		schema =
			isJsonArray(schema) && /^(?:0|[1-9][0-9]*)$/u.test(token)
				? schema[Number(token)]
				: schemaChild(schema, token)
		if (startsSchemaResource(schema)) {
			return undefined
		}
	}
	return schema
}

type QueryForm = "named" | "exploded"
type QueryForms = HashSet.HashSet<QueryForm>
type FormCache = Map<Schema.JsonObject, Map<Schema.JsonObject, Map<number, QueryForms>>>

const noQueryForm = HashSet.empty<QueryForm>()
const namedQueryValue = HashSet.make("named" as const)
const explodedQueryObject = HashSet.make("exploded" as const)
const unknownQueryForm = HashSet.make("named" as const, "exploded" as const)

const formForType = (type: Json): QueryForms => {
	switch (type) {
		case "object":
			return explodedQueryObject
		case "array":
		case "boolean":
		case "integer":
		case "number":
		case "string":
			return namedQueryValue
		case "null":
			return noQueryForm
		default:
			return unknownQueryForm
	}
}

const formForValue = (value: Schema.Json): QueryForms =>
	value === null ? noQueryForm : isJsonObject(value) ? explodedQueryObject : namedQueryValue

const queryForm = (
	schema: Json,
	root: Schema.JsonObject,
	forms: FormCache,
	depth = 0,
): QueryForms => {
	if (!isJsonObject(schema)) {
		return schema === false ? noQueryForm : unknownQueryForm
	}
	if (depth >= DEFAULT_OPENAPI_LIMITS.maxDepth) {
		return unknownQueryForm
	}

	// A nested schema can establish a new base for its fragment references.
	const resource = startsSchemaResource(schema) ? schema : root
	let resourceForms = forms.get(resource)
	if (resourceForms === undefined) {
		resourceForms = new Map()
		forms.set(resource, resourceForms)
	}
	// A reference reached with less depth remaining can establish fewer forms.
	let depths = resourceForms.get(schema)
	if (depths === undefined) {
		depths = new Map()
		resourceForms.set(schema, depths)
	}
	const known = depths.get(depth)
	if (known !== undefined) {
		return known
	}

	const nested = (value: Json) => queryForm(value, resource, forms, depth + 1)
	const type = own(schema, "type")
	let form = isJsonArray(type)
		? type.reduce((current, member) => HashSet.union(current, formForType(member)), noQueryForm)
		: formForType(type)
	const constant = own(schema, "const")
	if (constant !== undefined) {
		form = HashSet.intersection(form, formForValue(constant))
	}
	const values = own(schema, "enum")
	if (isJsonArray(values)) {
		form = HashSet.intersection(
			form,
			values.reduce((current, value) => HashSet.union(current, formForValue(value)), noQueryForm),
		)
	}
	const ref = own(schema, "$ref")
	if (typeof ref === "string") {
		form = HashSet.intersection(form, nested(resolveLocalReference(resource, ref)))
	}
	const all = own(schema, "allOf")
	if (isJsonArray(all)) {
		for (const branch of all) {
			if (HashSet.isEmpty(form)) {
				break
			}
			form = HashSet.intersection(form, nested(branch))
		}
	}
	for (const key of ["anyOf", "oneOf"]) {
		const alternatives = own(schema, key)
		if (isJsonArray(alternatives)) {
			let possible = noQueryForm
			for (const branch of alternatives) {
				if (HashSet.isSubset(form, possible)) {
					break
				}
				possible = HashSet.union(possible, nested(branch))
			}
			form = HashSet.intersection(form, possible)
		}
	}
	depths.set(depth, form)
	return form
}

const isHeaderText = (text: string): boolean => {
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index)
		if (code !== 9 && (code < 32 || code === 127 || code > 255)) {
			return false
		}
	}
	return true
}

const parseBase = (baseUrl: string): Effect.Effect<URL, Failure> =>
	isOpenApiBaseUrl(baseUrl)
		? Effect.succeed(new URL(baseUrl))
		: fail(
				"invalid_base_url",
				"The base URL must be a public HTTPS URL without credentials, query or fragment.",
			)

const UNSAFE_SEGMENT = /[\\;]|%2f|%5c|%3b/iu
const PATH_PARAMETER = /\{([^{}]*)\}/gu
const hasUnsafeSegments = (path: string): boolean =>
	UNSAFE_SEGMENT.test(path) || path.includes("//")

const pathUrl = (origin: string, path: string, prefix: string): URL | undefined => {
	const target = `${origin}${path}`
	const url = URL.canParse(target) ? new URL(target) : undefined
	return url?.origin === origin &&
		url.search === "" &&
		url.hash === "" &&
		url.pathname === path &&
		url.pathname.startsWith(`${prefix}/`)
		? url
		: undefined
}

export const validOperationPath = (operation: OpenApiOperation): boolean => {
	if (!operation.path.startsWith("/")) {
		return false
	}
	const pathNames = new Set(
		operation.parameters.filter((parameter) => parameter.in === "path").map(({ name }) => name),
	)
	const placeholders = [...operation.path.matchAll(PATH_PARAMETER)].map(([, name]) => name)
	const sample = operation.path.replaceAll(PATH_PARAMETER, "parameter")
	return (
		placeholders.every((name) => name !== undefined && pathNames.has(name)) &&
		!/[{}]/u.test(sample) &&
		!hasUnsafeSegments(sample) &&
		pathUrl("https://operation.invalid", sample, "") !== undefined
	)
}

export const buildRequest = (
	operation: OpenApiOperation,
	args: Schema.Json | undefined,
	baseUrl: string,
): Effect.Effect<OpenApiHttpRequest, OpenApiRequestError> =>
	Effect.gen(function* () {
		const base = yield* parseBase(baseUrl)
		const input = args ?? {}
		if (!isJsonObject(input)) {
			return yield* fail("invalid_arguments", "The arguments must be an object.")
		}
		const body = own(input, "body")
		if (body !== undefined && (operation.method === "get" || operation.method === "head")) {
			return yield* fail("invalid_arguments", "This request method does not take a body.")
		}
		const stray = Object.keys(input).find(
			(key) => key !== "path" && key !== "query" && key !== "headers" && key !== "body",
		)
		if (stray !== undefined || (operation.body === undefined && body !== undefined)) {
			return yield* fail(
				"invalid_arguments",
				`"${stray ?? "body"}" is not part of this tool's arguments.`,
			)
		}
		const declared = (location: OpenApiParameter["in"]) =>
			operation.parameters.filter((spec) => spec.in === location)
		const pathArgs = yield* group(input, "path", declared("path"))
		const querySpecs = declared("query")
		const queryArgs = yield* group(input, "query", querySpecs)
		const headerArgs = yield* group(input, "headers", declared("header"))

		if (!operation.path.startsWith("/")) {
			return yield* fail("unsafe_path", "The path template must start with a slash.")
		}
		const pathSpecs = new Map(declared("path").map((spec) => [spec.name, spec]))
		const segments = new Map<string, string>()
		for (const [, name = ""] of operation.path.matchAll(PATH_PARAMETER)) {
			const value = own(pathArgs, name)
			const spec = pathSpecs.get(name)
			if (absent(value, spec)) {
				return yield* fail("missing_argument", `The path parameter "${name}" is required.`, name)
			}
			const text = (yield* spec === undefined ? scalars(value, name) : serialized(spec, value))
				.map(encodeURIComponent)
				.join(",")
			if (text === "" || text === "." || text === ".." || UNSAFE_SEGMENT.test(text)) {
				return yield* fail(
					"unsafe_path",
					`The path parameter "${name}" cannot be empty, a dot segment, or hold a slash, backslash or semicolon.`,
					name,
				)
			}
			segments.set(name, text)
		}
		const prefix = openApiBasePath(base)
		const path = `${prefix}${operation.path.replaceAll(
			PATH_PARAMETER,
			(_match, name: string) => segments.get(name) ?? "",
		)}`
		if (hasUnsafeSegments(path)) {
			return yield* fail("unsafe_path", "The path contains an invalid segment.")
		}
		const url = pathUrl(base.origin, path, prefix)
		if (url === undefined) {
			return yield* fail("unsafe_path", "The arguments do not fit this tool's path.")
		}

		const query: Array<string> = []
		const owners = new Map<string, string>()
		const byName = new Map(querySpecs.map((spec) => [spec.name, spec]))
		const queryProperties = schemaChild(
			schemaChild(schemaChild(operation.input_schema, "properties"), "query"),
			"properties",
		)
		const forms: FormCache = new Map()
		// An omitted argument can still own its declared field.
		const ownsDeclaredName = (name: string): boolean => {
			const spec = byName.get(name)
			if (spec === undefined || spec.style === "deepObject") {
				return false
			}
			if (spec.style !== "form" || !spec.explode) {
				return true
			}
			const shape = queryForm(schemaChild(queryProperties, name), operation.input_schema, forms)
			return HashSet.has(shape, "named") && !HashSet.has(shape, "exploded")
		}
		for (const spec of querySpecs) {
			const value = own(queryArgs, spec.name)
			if (!absent(value, spec)) {
				const fixed = fixedQueryValue(schemaChild(queryProperties, spec.name))
				if (fixed !== undefined && value !== fixed) {
					return yield* fail(
						"invalid_arguments",
						`The query parameter "${spec.name}" must keep its declared value.`,
						spec.name,
					)
				}
				const pairs = yield* queryPairs(spec, value)
				if (spec.required && pairs.length === 0) {
					return yield* fail(
						"unsupported_value",
						`The required query parameter "${spec.name}" needs at least one item or property with its declared serialization.`,
						spec.name,
					)
				}
				for (const [name, encodedValue] of pairs) {
					const owner =
						owners.get(name) ?? (name !== spec.name && ownsDeclaredName(name) ? name : undefined)
					if (owner !== undefined && owner !== spec.name) {
						return yield* fail(
							"invalid_arguments",
							`The query parameter ${JSON.stringify(spec.name)} uses the field ${JSON.stringify(name)} assigned to ${JSON.stringify(owner)}.`,
							spec.name,
						)
					}
					owners.set(name, spec.name)
					query.push(`${encodeURIComponent(name)}=${encodedValue}`)
				}
			} else if (spec.required) {
				return yield* fail(
					"missing_argument",
					`The query parameter "${spec.name}" is required.`,
					spec.name,
				)
			}
		}
		url.search = query.join("&")

		const headers: Array<readonly [string, string]> = []
		for (const spec of declared("header")) {
			const name = spec.name.toLowerCase()
			if (CREDENTIAL_HEADERS.has(name) || TRANSPORT_HEADERS.has(name)) {
				continue
			}
			const value = own(headerArgs, spec.name)
			if (absent(value, spec)) {
				if (spec.required) {
					return yield* fail(
						"missing_argument",
						`The header "${spec.name}" is required.`,
						spec.name,
					)
				}
				continue
			}
			const text = (yield* serialized(spec, value)).join(",")
			if (!HEADER_NAME.test(spec.name) || !isHeaderText(text)) {
				return yield* fail(
					"unsupported_value",
					`The header "${spec.name}" holds characters a header cannot carry.`,
					spec.name,
				)
			}
			headers.push([name, text])
		}

		if (operation.body !== undefined && body === undefined && operation.body.required) {
			return yield* fail("missing_argument", "This tool requires a body.", "body")
		}
		if (operation.body !== undefined && body !== undefined) {
			headers.push(["content-type", operation.body.content_type])
		}
		// The application range covers vendor JSON media types.
		headers.push([
			"accept",
			"application/json, text/*;q=0.9, application/*;q=0.8, application/octet-stream;q=0",
		])

		return {
			method: operation.method.toUpperCase(),
			url: url.href,
			headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}
	})
