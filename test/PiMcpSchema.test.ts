import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import { compile } from "@earendil-works/pi-schema"
import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { ApiAnswer, openApiAnswerOf } from "../src/Host/OpenApi.ts"
import { outcomeOf } from "../src/OpenApi/OpenApiCall.ts"
import { mcpExtension, mcpRegistry, mcpSearchExtension, withinCatalog } from "../src/Pi/PiMcp.ts"
import { makeSessionMcp } from "../src/Pi/PiMcpSession.ts"
import type { McpCallOutcome, McpToolDescriptor } from "../src/Pi/PiMcpTypes.ts"

const binding = {
	name: "docs",
	url: "https://docs.mcp.example/mcp",
	credential_id: null,
	vault_id: null,
}

const offered = (
	tools: ReadonlyArray<McpToolDescriptor>,
	answer: McpCallOutcome = { ok: true, content: [{ type: "text", text: "done" }], isError: false },
	kind?: "HTTP API",
) => {
	const listed = { status: "listed" as const, tools }
	const sent: Array<Schema.JsonObject> = []
	const extension = mcpExtension(
		binding,
		listed,
		mcpRegistry([{ binding, tools: listed }]),
		(_binding, _tool, args) => {
			sent.push(args)
			return Promise.resolve(answer)
		},
		kind,
	)
	const tool = (name: string) => {
		const registered = (extension.tools ?? []).find((entry) => entry.name === `mcp__docs__${name}`)
		expect(registered, name).toBeDefined()
		return registered!
	}
	return { tool, sent }
}

it("loads the exact deferred alias and leaves an already offered result on the same page", async () => {
	const name = "mcp__docs__search"
	const connections = [{ name: "docs", status: "listed" }] as const
	const tool = mcpSearchExtension({
		tools: [{ name, description: "Search the documents." }],
		connections,
	}).tools?.[0]
	expect(tool?.name).toBe("tool_search")
	if (tool === undefined) {
		throw new Error("Expected connector search.")
	}
	const args = { query: name }
	const result = await tool.execute(
		args,
		{ agent: async () => ({ deferred: [{ name }] }) } as never,
		{} as never,
	)
	expect(result).toMatchObject({
		control: { addTools: [name] },
		details: { loaded: [name] },
		output: [
			{
				type: "text",
				text: JSON.stringify({
					items: [{ name, description: "Search the documents." }],
					connections,
					nextOffset: null,
				}),
			},
		],
	})
	const repeated = await tool.execute(
		args,
		{ agent: async () => ({ deferred: [] }) } as never,
		{} as never,
	)
	expect(repeated).toMatchObject({ output: result.output, details: { loaded: [] } })
	expect(repeated).not.toHaveProperty("control")
})

it("keeps later catalogs available for model lookup when scripts reach their catalog budget", async () => {
	const tools = Array.from({ length: 28 }, (_, i) => ({
		name: `entry${i}`,
		description: "A".repeat(8_000),
		inputSchema: { type: "object" },
	}))
	const sources = Array.from({ length: 6 }, (_, i) => {
		const name = i === 0 ? "source-a" : i === 5 ? "source_a" : `source${i}`
		return {
			binding: { ...binding, name, url: `https://source${i}.example/mcp` },
			tools: {
				status: "listed" as const,
				tools: [{ name: "sync", description: "Sync.", inputSchema: { type: "object" } }, ...tools],
			},
		}
	})
	const allowed = sources.map(({ binding }) => ({
		type: "mcp_toolset" as const,
		mcp_server_name: binding.name,
		default_config: { permission_policy: { type: "always_allow" as const } },
	}))
	expect(withinCatalog(sources, allowed).at(-1)?.tools.status).toBe("unavailable")
	const kv = new Map(
		sources.map(({ binding, tools }) => [
			`mcp-catalog:${binding.name}`,
			JSON.stringify({ binding, turn: 1, checkedAt: 1, catalog: tools }),
		]),
	)
	const session = makeSessionMcp({
		kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
		admittedTurn: () => 1,
		agentTools: () => allowed,
		vaults: {
			list: async () => {
				throw new Error("Expected the retained catalog.")
			},
			call: async () => {
				throw new Error("Discovery must not invoke the provider.")
			},
			api: async () => {
				throw new Error("Discovery must not invoke the provider.")
			},
		},
	})
	session.publish(1, { servers: sources.map(({ binding }) => binding), networking: null })
	const catalog = session.managedCatalog()
	expect(catalog.connections).toEqual(
		sources.map(({ binding }) => ({ name: binding.name, status: "listed" })),
	)
	const last = catalog.tools.find(
		({ server, publicName }) => server === "source_a" && publicName === "entry27",
	)
	expect(last?.scriptDiscoverable).toBe(false)
	await expect(last?.describe(new AbortController().signal)).resolves.toEqual({
		name: last?.name,
		input_schema: { type: "object" },
	})
	expect(session.toolOf("mcp__source-a__sync")).toMatchObject({
		server: "source-a",
		tool: "sync",
	})
	const competing = catalog.tools.find(
		({ server, publicName }) => server === "source_a" && publicName === "sync",
	)
	expect(competing?.name).toMatch(/^mcp__source_a__sync_[a-z0-9]+$/u)
})

it("loads one exact schema from the original authorized catalog after reopening", async () => {
	const name = "mcp__docs__order"
	const inputSchema = { type: "object", properties: { id: { type: "string", minLength: 3 } } }
	const schema = { type: "object", properties: { value: { description: "X".repeat(800) } } }
	const invalid = { type: "object", properties: { missing: { $ref: "#/$defs/missing" } } }
	const tooLarge = { type: "object", properties: { value: { description: "📦".repeat(5_000) } } }
	const kv = new Map<string, string>()
	const selected = { ...binding, vault_id: "vault_fixture", credential_id: "credential_fixture" }
	const descriptors = [
		{ name: "order", description: "Read an order.", inputSchema },
		{ name: "malformed", description: "Malformed schema.", inputSchema: invalid },
		{ name: "oversized", description: "Oversized schema.", inputSchema: tooLarge },
		...Array.from({ length: 40 }, (_, i) => ({
			name: `entry${i}`,
			description: "Read an entry.",
			inputSchema: schema,
		})),
	]
	let generation = "first-generation"
	let lists = 0
	const open = () =>
		makeSessionMcp({
			kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
			admittedTurn: () => 1,
			agentTools: () => [],
			vaults: {
				authorization: async () => generation,
				list: async () => {
					lists++
					return { ok: true, tools: descriptors }
				},
				call: async () => {
					throw new Error("Discovery must never invoke a provider tool.")
				},
				api: async () => {
					throw new Error("Discovery must never dispatch an HTTP operation.")
				},
			},
		})
	const session = open()
	expect(session.publish(1, { servers: [selected], networking: null })).toBe(true)
	await session.discover(1)
	const getTool = (name: string) => {
		const found = open()
			.extensions()
			.flatMap(({ tools }) => tools ?? [])
			.find((tool) => tool.name === name)
		expect(found, name).toBeDefined()
		return found!
	}
	const api = { agent: async () => ({ deferred: [{ name }] }) } as never
	const document = getTool("mcp__describe_tool")
	const description = await document.execute({ name }, api, {} as never)
	expect(description).toMatchObject({
		output: [{ type: "text", text: JSON.stringify({ name, input_schema: inputSchema }) }],
		control: { addTools: [name] },
	})
	const search = await getTool("tool_search").execute({ query: name }, api, {} as never)
	expect(search).not.toHaveProperty("control")
	for (const invalidName of ["order", "mcp__docs__malformed", "mcp__docs__oversized"]) {
		const result = await document.execute({ name: invalidName }, api, {} as never)
		expect(result).toMatchObject({ isError: true })
		expect(result).not.toHaveProperty("control")
	}
	generation = "replacement-generation"
	expect(await document.execute({ name }, api, {} as never)).toMatchObject({ isError: true })
	expect(lists).toBe(1)
})

describe("An MCP server's JSON Schema", () => {
	it("is offered exactly as published: a `$ref` member of a literal value is data, and reaches the server unchanged", async () => {
		const inputSchema = {
			type: "object",
			properties: {
				ticket: { const: { $ref: "ticket-42" } },
				kind: { enum: [{ $ref: "https://example.com/a.json" }, "plain"] },
				note: {
					type: "object",
					default: { $ref: "elsewhere.json" },
					examples: [{ $ref: "https://example.com/b.json" }],
				},
			},
			required: ["ticket"],
		}
		const { tool, sent } = offered([{ name: "file", description: "Files a ticket.", inputSchema }])
		const registered = tool("file")
		expect(registered.parameters).toEqual(inputSchema)
		expect(registered.description).toBe("Files a ticket.")
		const args = {
			ticket: { $ref: "ticket-42" },
			kind: { $ref: "https://example.com/a.json" },
			note: { $ref: "elsewhere.json" },
		}
		expect(compile(registered.parameters as never).check(args)).toBe(true)
		await registered.execute(args, {} as never, {} as never)
		expect(sent).toEqual([args])
	})

	it("offers a tool whose schema Pi cannot check with any object as its arguments, says so, and still calls it", async () => {
		const { tool, sent } = offered([
			{
				name: "remote",
				description: "Uses a shared schema.",
				inputSchema: {
					type: "object",
					properties: { order: { $ref: "https://schemas.example.com/order.json" } },
				},
			},
			{
				name: "dangling",
				description: "",
				inputSchema: { type: "object", properties: { a: { $ref: "#/$defs/missing" } } },
			},
		])
		const remote = tool("remote")
		expect(remote.parameters).toEqual({ type: "object" })
		expect(remote.description).toMatch(/^Uses a shared schema\. .*could not be used.*unchecked\.$/)
		expect(tool("dangling").parameters).toEqual({ type: "object" })
		expect(tool("dangling").description).toMatch(/^The input schema .*unchecked\.$/)
		const args = { order: { id: 7, lines: [{ sku: "a" }] } }
		expect(await remote.execute(args, {} as never, {} as never)).toMatchObject({
			output: [{ type: "text", text: "done" }],
			isError: false,
		})
		expect(sent).toEqual([args])
	})

	it("types a result for scripts only by an output schema Pi can check; otherwise the script gets the text", async () => {
		const answer: McpCallOutcome = {
			ok: true,
			content: [],
			structuredContent: { total: 3 },
			isError: false,
		}
		const inputSchema = { type: "object" }
		const { tool } = offered(
			[
				{
					name: "typed",
					description: "",
					inputSchema,
					outputSchema: { type: "object", properties: { total: { const: { $ref: "x" } } } },
				},
				{
					name: "untyped",
					description: "",
					inputSchema,
					outputSchema: { $ref: "https://schemas.example.com/total.json" },
				},
			],
			answer,
		)
		expect(tool("typed").structuredOutputSchema).toEqual({
			type: "object",
			properties: { total: { const: { $ref: "x" } } },
		})
		expect(await tool("typed").execute({}, {} as never, {} as never)).toMatchObject({
			structuredOutput: { total: 3 },
		})
		expect(tool("untyped").structuredOutputSchema).toBeUndefined()
		const text = await tool("untyped").execute({}, {} as never, {} as never)
		expect(text).toMatchObject({ output: [{ type: "text", text: '{"total":3}' }] })
		expect(text).not.toHaveProperty("structuredOutput")
	})

	it("returns an MCP failure as error text even when the server includes a typed value", async () => {
		const { tool } = offered(
			[
				{
					name: "report",
					description: "Read the report.",
					inputSchema: { type: "object" },
					outputSchema: { type: "object", properties: { status: { type: "string" } } },
				},
			],
			{
				ok: true,
				content: [{ type: "text", text: "Report data is unavailable." }],
				structuredContent: { status: "unavailable" },
				isError: true,
			},
		)
		expect(await tool("report").execute({}, {} as never, {} as never)).toEqual({
			output: [{ type: "text", text: "Report data is unavailable." }],
			isError: true,
			details: expect.anything(),
		})
	})
})

it.each([
	{
		status: 200,
		body: '{"count":4}',
		media: "application/json",
		value: { count: 4 },
	},
	{
		status: 200,
		body: '{"count":false}',
		media: "application/json",
		value: 'HTTP 200\ncontent-type: application/json\n\n{"count":false}',
	},
	{
		status: 202,
		body: "Pending.",
		media: "text/plain",
		value: "HTTP 202\ncontent-type: text/plain\n\nPending.",
	},
])("returns an HTTP script value for $status $body", async ({ status, body, media, value }) => {
	const output_schema = {
		type: "object",
		properties: { count: { $ref: "#/$defs/count" } },
		required: ["count"],
		$defs: { count: { type: "integer" } },
	}
	const operation: OpenApiOperation = {
		name: "report",
		description: "Read a report.",
		method: "post",
		path: "/report",
		parameters: [],
		input_schema: { type: "object" },
		output_schema,
	}
	const response = new Response(body, { status, headers: { "content-type": media } })
	const answer = await openApiAnswerOf(response, "POST", new AbortController().signal)
	const { tool } = offered(
		[
			{
				name: operation.name,
				description: operation.description,
				inputSchema: operation.input_schema,
				outputSchema: output_schema,
			},
		],
		outcomeOf(operation, answer),
		"HTTP API",
	)
	const report = tool("report")
	const schema = report.structuredOutputSchema
	expect(schema).toBeDefined()
	const validate = compile(schema!)
	expect(validate.check(value)).toBe(true)
	expect(validate.check({ count: false })).toBe(false)
	expect(await report.execute({}, {} as never, {} as never)).toMatchObject({
		isError: false,
		structuredOutput: value,
	})
})

it.for([
	{ label: "declared length", headers: new Headers({ "content-length": "4" }) },
	{ label: "streamed bytes", headers: new Headers() },
])("reports a host OpenAPI response budget exceeded by $label", async ({ headers }) => {
	const signal = new AbortController().signal
	const exact = await openApiAnswerOf(new Response("éé"), "GET", signal, undefined, 4)
	expect(exact).toMatchObject({ ok: true, body: "éé" })

	const refused = await openApiAnswerOf(
		new Response("éé", { headers }),
		"POST",
		signal,
		undefined,
		3,
	)
	expect(Schema.decodeUnknownSync(ApiAnswer)(refused)).toMatchObject({
		ok: false,
		too_large: true,
		message: expect.stringContaining("The operation may have taken effect."),
	})
})
