import type { OpenApiOperation } from "../src/Protocol/ProtocolSchemas.ts"
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai"
import { CompactionTask } from "@earendil-works/pi-durable"
import type { CompactionHooks } from "@earendil-works/pi-durable"
import { compile } from "@earendil-works/pi-schema"
import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { ApiAnswer, openApiAnswerOf } from "../src/Host/OpenApi.ts"
import { outcomeOf } from "../src/OpenApi/OpenApiCall.ts"
import { loadToolSurface } from "../src/Pi/Codemode.ts"
import { mcpExtension, mcpRegistry, withinCatalog } from "../src/Pi/PiMcp.ts"
import { makeSessionMcp } from "../src/Pi/PiMcpSession.ts"
import type { McpCallOutcome, McpToolDescriptor } from "../src/Pi/PiMcpTypes.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import {
	SAVED_CONNECTOR_SEARCH_EXTENSION,
	withholdSavedConnectorResult,
} from "../src/LegacyDiscovery/index.ts"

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

it("keeps exact schema lookup for an admitted large catalog from before the discovery upgrade", async () => {
	const credentialed = { ...binding, credential_id: "credential", vault_id: "vault" }
	const admittedMcp = { servers: [credentialed], networking: null }
	const oldAdmission = { turn: 1, admittedAt: 20, ...admittedMcp }
	const inputSchema = {
		type: "object",
		properties: { ticket: { const: "ticket-42" } },
		required: ["ticket"],
	}
	const outputSchema = { type: "object", properties: { status: { type: "string" } } }
	const tools = [
		{ name: "write", description: "Write the ticket.", inputSchema, outputSchema },
		...Array.from({ length: 5 }, (_, index) => ({
			name: `entry${index}`,
			description: "Catalog entry. ".repeat(500),
			inputSchema: { type: "object" },
		})),
	]
	const kv = new Map([
		["mcp-turn", JSON.stringify(oldAdmission)],
		[
			"mcp-catalog:docs",
			JSON.stringify({
				binding: credentialed,
				turn: 1,
				checkedAt: 20,
				generation: "admitted-generation",
				catalog: { status: "listed", tools },
			}),
		],
	])
	let admittedTurn = 1
	let generation: string | null = "admitted-generation"
	let enabled = true
	const session = makeSessionMcp({
		kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
		admittedTurn: () => admittedTurn,
		agentTools: () => [
			{
				type: "mcp_toolset",
				mcp_server_name: "docs",
				configs: [{ name: "write", enabled }],
			},
		],
		vaults: {
			authorization: async (vault, credential) => {
				expect([vault, credential]).toEqual(["vault", "credential"])
				return generation
			},
			list: async () => {
				throw new Error("Schema lookup must use the retained catalog.")
			},
			call: async () => {
				throw new Error("Schema lookup must not call the connector.")
			},
			api: async () => {
				throw new Error("Schema lookup must not call the API.")
			},
		},
	})
	const lookup = () =>
		session
			.extensions()
			.flatMap((extension) => extension.tools ?? [])
			.find((tool) => tool.name === "mcp__describe_tool")
	const registry = createCheckfuRegistry()
	const toolSurface = await loadToolSurface()
	for (const extension of toolSurface({} as never, session.extensions())) {
		registry.install(extension)
	}
	const installedNames = registry
		.snapshot()
		.tools()
		.map(({ tool }) => tool.name)
	expect(installedNames.filter((name) => name === "tool_search")).toHaveLength(1)
	const describe = registry
		.snapshot()
		.tools()
		.find(({ tool }) => tool.name === "mcp__describe_tool")?.tool
	const search = registry
		.snapshot()
		.tools()
		.find(({ tool }) => tool.name === "tool_search")?.tool
	expect(describe?.callers).toEqual(["model"])
	const name = "mcp__docs__write"
	const api = { agent: async () => ({ deferred: [{ name }] }) }
	const run = (requested = name) =>
		describe!.execute({ name: requested }, api as never, {} as never)
	const readPage = async () => {
		const result = await search!.execute(
			{ query: "write", limit: 1, offset: 0 },
			api as never,
			{} as never,
		)
		const page = result.output?.[0]
		if (page?.type !== "text") {
			throw new Error("Expected a connector search page.")
		}
		expect(result.control).toBeUndefined()
		return JSON.parse(page.text) as Schema.Json
	}
	expect(await readPage()).toMatchObject({ items: [{ name }], nextOffset: null })
	const call: ToolCall = {
		id: "saved-schema-lookup",
		name: "mcp__describe_tool",
		type: "toolCall",
		arguments: { name },
	}
	const saved: ToolResultMessage = {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [
			{
				type: "text",
				text: JSON.stringify({ name, input_schema: inputSchema, output_schema: outputSchema }),
			},
		],
		details: { loaded: [name] },
		isError: false,
		timestamp: 22,
	}
	const projection = session.savedCatalogProjection(1)
	expect(await projection(saved, call)).toBe(saved)
	expect(await withholdSavedConnectorResult(saved, call)).toMatchObject({ isError: true })
	const ordinary = { ...saved, details: null }
	expect(await withholdSavedConnectorResult(ordinary, call)).toBe(ordinary)
	const compaction = registry
		.snapshot()
		.extension(SAVED_CONNECTOR_SEARCH_EXTENSION)
		?.hooks?.find((hook) => hook.task === CompactionTask.definition.name)?.handlers as
		| CompactionHooks
		| undefined
	expect(
		compaction?.beforeCompact(
			{ messages: [saved], reason: "threshold" } as never,
			{} as never,
			{} as never,
		),
	).toEqual({ kind: "decline" })
	expect(await run()).toEqual({
		output: [
			{
				type: "text",
				text: JSON.stringify({ name, input_schema: inputSchema, output_schema: outputSchema }),
			},
		],
		details: { loaded: [name] },
		control: { addTools: [name] },
	})
	expect(await run("mcp__other__write")).toMatchObject({ isError: true })
	generation = "replacement-generation"
	expect(await run()).toMatchObject({ isError: true })
	generation = null
	expect(await run()).toMatchObject({ isError: true })
	const withheld = await projection(saved, call)
	expect(withheld).toMatchObject({ toolCallId: call.id, toolName: call.name, isError: true })
	expect(JSON.stringify(withheld.content)).not.toContain("ticket-42")
	expect(await readPage()).toMatchObject({
		items: [],
		connections: [{ name: "docs", status: "unavailable" }],
	})
	generation = "admitted-generation"
	enabled = false
	expect(await run()).toMatchObject({ isError: true })
	enabled = true
	expect(session.publish(1, admittedMcp)).toBe(true)
	expect(JSON.parse(kv.get("mcp-turn")!)).toEqual(oldAdmission)
	expect(lookup()).toBeDefined()

	admittedTurn = 2
	expect(await run()).toMatchObject({ isError: true })
	expect(lookup()).toBeUndefined()
	expect(session.publish(2, admittedMcp)).toBe(true)
	expect(JSON.parse(kv.get("mcp-turn")!)).toMatchObject({ turn: 2, toolDiscovery: 2 })
	expect(lookup()).toBeUndefined()
	const freshSurface = toolSurface({} as never, session.extensions())
	const freshSearch = freshSurface
		.flatMap((extension) => extension.tools ?? [])
		.find((tool) => tool.name === "tool_search")
	expect(freshSearch?.description).toContain("Searches over deferred tool metadata")
	expect(
		freshSurface.some((extension) =>
			extension.hooks?.some((hook) => hook.task === CompactionTask.definition.name),
		),
	).toBe(false)
	kv.set("mcp-turn", JSON.stringify({ ...oldAdmission, turn: 2, servers: [] }))
	expect(session.legacyDiscovery(2)).toBe(false)
})

it("keeps later catalogs available for model lookup when scripts reach their catalog budget", async () => {
	const tools = Array.from({ length: 28 }, (_, i) => ({
		name: `entry${i}`,
		description: "A".repeat(8000),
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
	expect(session.toolOf("mcp__source-a__sync")).toMatchObject({
		server: "source-a",
		tool: "sync",
	})
	const competing = catalog.tools.find(
		({ server, publicName }) => server === "source_a" && publicName === "sync",
	)
	expect(competing?.name).toMatch(/^mcp__source_a__sync_[a-z0-9]+$/u)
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
	expect(Schema.decodeSync(ApiAnswer)(refused)).toMatchObject({
		ok: false,
		too_large: true,
		message: expect.stringContaining("The operation may have taken effect."),
	})
})
