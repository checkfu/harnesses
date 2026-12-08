import type { OpenApiOperation, OpenApiParameter } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { outcomeOf } from "../src/OpenApi/OpenApiCall.ts"
import { buildRequest } from "../src/OpenApi/OpenApiRequest.ts"
import { publicDocumentHost } from "../src/OpenApi/OpenApiUrl.ts"

const base = "https://api.example.com/v1"
const text = { type: "string" }
const filter = { type: "object", additionalProperties: text }

const search = (
	properties: Schema.JsonObject,
	deepObject?: string,
	$defs: Schema.JsonObject = {},
): OpenApiOperation => ({
	name: "search",
	description: "",
	method: "get",
	path: "/search",
	parameters: Object.keys(properties).map((name): OpenApiParameter => ({
		name,
		in: "query",
		required: false,
		style: name === deepObject ? "deepObject" : "form",
		explode: true,
	})),
	input_schema: {
		type: "object",
		properties: { query: { type: "object", properties } },
		$defs,
	},
})

describe("OpenAPI addresses", () => {
	it.each(["https://api.example.com/v1?", "https://api.example.com/v1#", "https://127.0.0.1/v1"])(
		"refuses a base URL outside the SDK contract: %s",
		async (url) => {
			const result = await Effect.runPromise(Effect.result(buildRequest(search({}), {}, url)))
			expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "invalid_base_url" } })
		},
	)

	it("accepts a public IP for an operation and requires a named host for document import", async () => {
		const url = "https://1.1.1.1/v1"
		const result = await Effect.runPromise(buildRequest(search({}), {}, url))
		expect(result.url).toBe(`${url}/search`)
		expect(publicDocumentHost(url)).toBe(false)
		expect(publicDocumentHost("https://metadata.azure.com./v1")).toBe(false)
		expect(publicDocumentHost("https://printer.local/v1")).toBe(false)
		expect(publicDocumentHost("https://api.example.com.:8443/v1?query=value")).toBe(true)
	})
})

describe("OpenAPI query fields", () => {
	const operation = search(
		{ filter, page: text, tag: { type: "array", items: text }, other: filter, scope: filter },
		"scope",
	)

	it.each([
		{ filter: { page: "next" } },
		{ filter: { page: "next" }, page: "current" },
		{ filter: { region: "east" }, other: { region: "west" } },
		{ filter: { "scope[page]": "outside" }, scope: { page: "inside" } },
	])("rejects fields owned by another argument in %j", async (query) => {
		const result = await Effect.runPromise(Effect.result(buildRequest(operation, { query }, base)))
		expect(result).toMatchObject({
			_tag: "Failure",
			failure: { reason: "invalid_arguments" },
		})
	})

	it("preserves repeated values from one argument and encodes distinct field names", async () => {
		const request = await Effect.runPromise(
			buildRequest(
				operation,
				{
					query: {
						filter: { Page: "separate", "x & ü": "a b" },
						tag: ["a", "b"],
						scope: { page: "inside" },
					},
				},
				base,
			),
		)
		expect(new URL(request.url).search).toBe(
			"?Page=separate&x%20%26%20%C3%BC=a%20b&tag=a&tag=b&scope%5Bpage%5D=inside",
		)
	})

	it("uses the local schema resource for an omitted parameter's reference", async () => {
		const operation = search(
			{
				filter,
				page: {
					$id: "https://schemas.example.com/page",
					anyOf: [{ $ref: "#/$defs/Cursor" }, { type: "null" }],
					$defs: { Cursor: text },
				},
				region: { $ref: "#/$defs/Cursor" },
			},
			undefined,
			{ Cursor: filter },
		)
		const conflict = buildRequest(operation, { query: { filter: { page: "next" } } }, base)
		expect(await Effect.runPromise(Effect.result(conflict))).toMatchObject({
			_tag: "Failure",
			failure: { reason: "invalid_arguments", parameter: "filter" },
		})
		const request = await Effect.runPromise(
			buildRequest(operation, { query: { filter: { region: "east" } } }, base),
		)
		expect(request.url).toBe(`${base}/search?region=east`)
	})
})

describe("an API answer given to the model", () => {
	const operation = {
		name: "getItem",
		description: "",
		method: "get" as const,
		path: "/items/{id}",
		parameters: [],
		input_schema: { type: "object" },
		output_schema: { type: "object" },
	}

	it("carries the status and body, as an error when the status is one", () => {
		expect(
			outcomeOf(operation, {
				ok: true,
				status: 404,
				content_type: "application/json",
				location: null,
				body: '{"error":"gone"}',
				allow_structured: true,
			}),
		).toEqual({
			ok: true,
			content: [
				{ type: "text", text: 'HTTP 404\ncontent-type: application/json\n\n{"error":"gone"}' },
			],
			isError: true,
		})
	})

	it("gives structured output for a JSON object when the operation declares one", () => {
		expect(
			outcomeOf(operation, {
				ok: true,
				status: 200,
				content_type: "application/json",
				location: null,
				body: '{"id":"1"}',
				allow_structured: true,
			}),
		).toMatchObject({ ok: true, structuredContent: { id: "1" }, isError: false })
	})
})
