import { renderToolSample, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import fc from "fast-check"
import { mcpPermission } from "../src/Pi/PiActions.ts"
import {
	MAX_TOOL_CATALOG_BYTES,
	MAX_TOOL_LIST_BYTES,
	mcpExtension,
	mcpRegistry,
	mcpToolDeclaration,
	withinCatalog,
} from "../src/Pi/PiMcp.ts"
import type { McpServerEntry } from "../src/Pi/PiMcp.ts"
import { listMcpTools } from "../src/Pi/PiMcpClient.ts"
import { MCP_PUBLISHED_KEY } from "../src/Pi/PiMcpTypes.ts"
import type { McpCallOutcome, McpToolDescriptor } from "../src/Pi/PiMcpTypes.ts"
import { MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH } from "../src/Protocol/SessionFields.ts"
import {
	MAX_PUBLIC_TOOL_NAME_LENGTH,
	MODEL_TOOL_NAME,
	assignToolNames,
} from "../src/Pi/PiToolNames.ts"
import type { ToolNames } from "../src/Pi/PiToolNames.ts"
import { MODEL_TEXT_LIMITS } from "../src/Pi/PiToolText.ts"

const DOCS = "https://docs.mcp.example/mcp"

const published = (texts: ReadonlyArray<string>, truncated?: true) => ({
	[MCP_PUBLISHED_KEY]: {
		content: texts.map((text) => ({ type: "text", text })),
		...(truncated === undefined ? {} : { truncated }),
	},
})

it.effect("keeps server tool hints for display and takes permission from the owner's policy", () =>
	Effect.gen(function* () {
		const listed = yield* listMcpTools({
			listTools: () =>
				Effect.succeed([
					{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
				]),
		})
		const tools = Option.getOrElse(listed, () => [])
		expect(tools).toEqual([
			{
				name: "search",
				description: "",
				inputSchema: { type: "object" },
				annotations: { readOnlyHint: true },
			},
		])
		expect(tools.map((tool) => mcpPermission([], "docs", tool)?.permission)).toEqual(["ask"])
	}),
)

const longTitle = `${"t".repeat(119)}😀😀`
it.effect.each([
	{
		name: "booleans",
		listed: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
		kept: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
		shown: { read_only: true, destructive: false, idempotent: true },
	},
	{
		name: "non-booleans",
		listed: { readOnlyHint: "yes", destructiveHint: 1, idempotentHint: null, openWorldHint: true },
		kept: undefined,
		shown: undefined,
	},
	{
		name: "mixed",
		listed: { readOnlyHint: "yes", destructiveHint: true, title: longTitle },
		kept: { destructiveHint: true },
		shown: { destructive: true },
	},
])("carries $name tool annotations from the listing to the descriptor", ({ listed, kept, shown }) =>
	Effect.gen(function* () {
		const tools = Option.getOrElse(
			yield* listMcpTools({
				listTools: () =>
					Effect.succeed([
						{ name: "search", inputSchema: { type: "object" }, annotations: listed },
					] as never),
			}),
			() => [],
		)
		const title = "title" in listed ? `${"t".repeat(119)}😀` : undefined
		expect(tools.map(({ title, annotations }) => ({ title, annotations }))).toEqual([
			{ title, annotations: kept },
		])
		const registry = mcpRegistry([
			{
				binding: { name: "docs", url: DOCS, credential_id: null, vault_id: null },
				tools: { status: "listed", tools },
			},
		])
		expect(registry.toolOf("mcp__docs__search")).toEqual({
			server: "docs",
			tool: "search",
			permission: "ask",
			permissionSource: "default",
			...(title === undefined ? {} : { title }),
			...(shown === undefined ? {} : { annotations: shown }),
		})
	}),
)

it.effect("keeps each tool's title from the listing or its annotations", () =>
	Effect.gen(function* () {
		const listed = yield* listMcpTools({
			listTools: () =>
				Effect.succeed([
					{ name: "create_issue", title: "Create issue", inputSchema: { type: "object" } },
					{
						name: "list_issues",
						inputSchema: { type: "object" },
						annotations: { title: "List issues" },
					},
					{ name: "search", inputSchema: { type: "object" } },
				]),
		})
		const tools = Option.getOrElse(listed, () => [])
		expect(tools.map(({ title }) => title)).toEqual(["Create issue", "List issues", undefined])
		expect(tools.map((tool) => mcpToolDeclaration(tool).title)).toEqual([
			"Create issue",
			"List issues",
			undefined,
		])
	}),
)

describe("MCP tool registry", () => {
	const binding = { name: "docs", url: DOCS, credential_id: null, vault_id: null }
	const descriptor = (name: string) => ({
		name,
		description: `Tool ${name}`,
		inputSchema: { type: "object" },
	})

	const listed = (...names: ReadonlyArray<string>) => [
		{ binding, tools: { status: "listed" as const, tools: names.map(descriptor) } },
	]
	const modelNameOf = (registry: ReturnType<typeof mcpRegistry>, tool: string): string =>
		[...registry.byName].find(([, registered]) => registered.tool.name === tool)?.[0] ?? ""

	type SampledSchema = NonNullable<Parameters<typeof renderToolSample>[0]["inputSchema"]>

	it("keeps the combined catalog a script starts with under its budget, and says which servers it left out", () => {
		const servers: ReadonlyArray<McpServerEntry> = Array.from({ length: 9 }, (_, server) => ({
			binding: {
				name: `s${server}`,
				url: `https://s${server}.mcp.example/mcp`,
				credential_id: null,
				vault_id: null,
			},
			tools: {
				status: "listed",
				tools: Array.from({ length: 30 }, (_, tool) => ({
					name: `tool_${tool}`,
					description: "d".repeat(8000),
					inputSchema: { type: "object", properties: { q: { type: "string" } } },
				})),
			},
		}))
		for (const { tools } of servers) {
			expect(new TextEncoder().encode(JSON.stringify(tools)).byteLength).toBeLessThan(
				MAX_TOOL_LIST_BYTES,
			)
		}
		const allowed = servers.map(({ binding }) => ({
			type: "mcp_toolset" as const,
			mcp_server_name: binding.name,
			default_config: { permission_policy: { type: "always_allow" as const } },
		}))
		const kept = withinCatalog(servers, allowed)
		const listedNow = kept.filter(({ tools }) => tools.status === "listed")
		const left = kept.filter(({ tools }) => tools.status === "unavailable")
		expect(listedNow.length).toBeGreaterThan(0)
		expect(left.length).toBeGreaterThan(0)
		expect(kept.map(({ tools }) => tools.status)).toEqual([
			...listedNow.map(() => "listed"),
			...left.map(() => "unavailable"),
		])
		const registry = mcpRegistry(kept, allowed)
		const dispatch = async (): Promise<McpCallOutcome> => ({
			ok: true,
			content: [],
			isError: false,
		})
		const extensions = kept.map(({ binding, tools }) =>
			mcpExtension(binding, tools, registry, dispatch),
		)
		const written = extensions
			.flatMap((extension) => extension.tools ?? [])
			.filter((tool) => tool.callers === undefined)
			.reduce((total, tool) => {
				const sample = renderToolSample({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.parameters as SampledSchema,
					outputSchema: (tool.structuredOutputSchema ?? { type: "string" }) as SampledSchema,
				})
				return (
					total +
					new TextEncoder().encode(
						JSON.stringify({
							name: tool.name,
							jsName: toCodemodeIdentifier(tool.name),
							description: sample,
						}),
					).byteLength
				)
			}, 0)
		expect(written).toBeLessThanOrEqual(MAX_TOOL_CATALOG_BYTES)
		for (const [index, { tools }] of kept.entries()) {
			if (tools.status === "unavailable") {
				expect(tools.reason).toContain("combined tool catalog is too large")
				expect(extensions[index]?.tools).toEqual([])
				expect(extensions[index]?.namespace?.description).toContain(
					"combined tool catalog is too large",
				)
			}
		}
	})

	it("charges the catalog budget only for tools a script can call", () => {
		const servers: ReadonlyArray<McpServerEntry> = Array.from({ length: 5 }, (_, index) => ({
			binding: { ...binding, name: `server_${index}` },
			tools: {
				status: "listed",
				tools: Array.from({ length: 30 }, (_, tool) => ({
					...descriptor(`tool_${tool}`),
					description: "Details about this operation. ".repeat(260),
				})),
			},
		}))
		const policies = [
			...servers.slice(0, 4).map(({ binding }) => ({
				type: "mcp_toolset" as const,
				mcp_server_name: binding.name,
				default_config: { enabled: false },
			})),
			{
				type: "mcp_toolset" as const,
				mcp_server_name: "server_4",
				default_config: { enabled: false },
				configs: [{ name: "tool_0", enabled: true }],
			},
		]
		const allowed = servers.map(({ binding }) => ({
			type: "mcp_toolset" as const,
			mcp_server_name: binding.name,
			default_config: { permission_policy: { type: "always_allow" as const } },
		}))
		expect(withinCatalog(servers, allowed).at(-1)?.tools.status).toBe("unavailable")
		expect(withinCatalog(servers).map(({ tools }) => tools.status)).toEqual(
			servers.map(() => "listed"),
		)
		const registry = mcpRegistry(withinCatalog(servers, policies), policies)
		expect([...registry.byName.keys()]).toEqual(["mcp__server_4__tool_0"])
		expect(registry.toolOf("mcp__server_4__tool_0")?.permission).toBe("ask")
	})

	it("lets the model alone call a tool that asks, and a script call a tool that is allowed", () => {
		const policies = [
			{
				type: "mcp_toolset" as const,
				mcp_server_name: "docs",
				default_config: { permission_policy: { type: "always_ask" as const } },
				configs: [{ name: "search", permission_policy: { type: "always_allow" as const } }],
			},
		]
		const servers = listed("search", "deploy")
		const registry = mcpRegistry(servers, policies)
		expect(registry.toolOf("mcp__docs__deploy")?.permission).toBe("ask")
		const dispatch = async (): Promise<McpCallOutcome> => ({
			ok: true,
			content: [],
			isError: false,
		})
		const extension = mcpExtension(binding, servers[0]!.tools, registry, dispatch)
		const callers = new Map(extension.tools?.map((tool) => [tool.name, tool.callers]))
		expect(callers.get("mcp__docs__deploy")).toEqual(["model"])
		expect(callers.get("mcp__docs__search")).toBeUndefined()
		const hidden = mcpExtension(
			binding,
			servers[0]!.tools,
			registry,
			dispatch,
			undefined,
			undefined,
			false,
		)
		expect(hidden.tools?.map((tool) => tool.callers)).toEqual([["model"], ["model"]])
	})

	it("offers a tool that asks when the toolset only sets an always_ask default", () => {
		const policies = [
			{
				type: "mcp_toolset" as const,
				mcp_server_name: "docs",
				default_config: { permission_policy: { type: "always_ask" as const } },
			},
		]
		const registry = mcpRegistry(listed("deploy"), policies)
		expect(registry.toolOf("mcp__docs__deploy")?.permission).toBe("ask")
		const reEnabled = [
			{
				type: "mcp_toolset" as const,
				mcp_server_name: "docs",
				default_config: { enabled: false },
				configs: [{ name: "deploy", enabled: true }],
			},
		]
		const named = mcpRegistry(listed("deploy", "search"), reEnabled)
		expect([...named.byName.keys()]).toEqual(["mcp__docs__deploy"])
		expect(named.toolOf("mcp__docs__deploy")?.permission).toBe("ask")
	})

	it("gives a long or unusual tool name a stable alias the model can call", async () => {
		const long = `search_${"really_".repeat(12)}long_name`
		const dotted = "files.read"
		const registry = mcpRegistry(listed(long, dotted, "search", `${long}2`))
		for (const tool of [long, dotted]) {
			const alias = modelNameOf(registry, tool)
			expect(alias).toMatch(MODEL_TOOL_NAME)
			expect(alias.startsWith("mcp__docs__")).toBe(true)
			expect(modelNameOf(mcpRegistry(listed("other", tool)), tool)).toBe(alias)
		}
		expect(modelNameOf(registry, "search")).toBe("mcp__docs__search")
		expect(modelNameOf(registry, long)).not.toBe(modelNameOf(registry, `${long}2`))

		const alias = modelNameOf(registry, long)
		expect(registry.toolOf(alias)).toEqual({
			server: "docs",
			tool: long,
			permission: "ask",
			permissionSource: "default",
		})
		const called: Array<string> = []
		const extension = mcpExtension(
			binding,
			{ status: "listed", tools: [descriptor(long), descriptor("search")] },
			registry,
			async (_binding, tool) => {
				called.push(tool.name)
				return { ok: true, content: [{ type: "text", text: "found" }], isError: false }
			},
		)
		expect(extension.namespace?.name).toBe("docs")
		const registration = extension.tools?.find((tool) => tool.name === alias)
		expect(registration?.deferred).toBe(true)
		const result = await registration!.execute({}, {} as never, {} as never)
		expect(called).toEqual([long])
		expect(result).toMatchObject({ output: [{ type: "text", text: "found" }], isError: false })
	})

	it("keeps two tools apart that a script would spell the same, and names a tool with a long name within the log's bound", async () => {
		const endless = `report_${"x".repeat(400)}`
		const registry = mcpRegistry(listed("find-item", "find_item", "plain", endless, `${endless}y`))
		const names = [...registry.byName.values()].map((registered) => registered.names)
		expect(new Set(names.map((name) => name.model)).size).toBe(5)
		expect(new Set(names.map((name) => name.script)).size).toBe(5)
		expect(modelNameOf(registry, "plain")).toBe("mcp__docs__plain")
		expect(modelNameOf(registry, "find-item")).not.toBe("mcp__docs__find-item")
		expect(modelNameOf(registry, "find_item")).not.toBe("mcp__docs__find_item")
		const called: Array<string> = []
		const extension = mcpExtension(binding, listed()[0]!.tools, registry, async (_b, tool) => {
			called.push(tool.name)
			return { ok: true, content: [], isError: false }
		})
		for (const tool of ["find-item", "find_item"]) {
			const name = modelNameOf(registry, tool)
			expect(registry.toolOf(name)).toEqual({
				server: "docs",
				tool,
				permission: "ask",
				permissionSource: "default",
			})
			await extension.tools
				?.find((offered) => offered.name === name)
				?.execute({}, {} as never, {} as never)
		}
		expect(called).toEqual(["find-item", "find_item"])
		expect(new Set(names.map((name) => toCodemodeIdentifier(name.model))).size).toBe(5)
		const logged = [endless, `${endless}y`].map(
			(tool) => registry.toolOf(modelNameOf(registry, tool))?.tool ?? "",
		)
		expect(logged.every((name) => name.length <= MAX_PUBLIC_TOOL_NAME_LENGTH)).toBe(true)
		expect(new Set(logged).size).toBe(2)
	})

	it("names any tools so that no two share a model name, a script name or a public name, whatever their order", () => {
		const name = fc.oneof(
			fc.constantFrom(
				"find-item",
				"find_item",
				"find.item",
				"",
				"a",
				"9lives",
				"é",
				"x".repeat(300),
			),
			fc.string({ maxLength: 12 }),
			fc.string({ minLength: 250, maxLength: 270 }),
		)
		const tool = fc.record({
			prefix: fc.constantFrom("", "mcp__docs__", "mcp__my-docs__", "mcp__my_docs__"),
			name,
		})
		fc.assert(
			fc.property(fc.array(tool, { maxLength: 24 }), (tools) => {
				const named = assignToolNames(tools)
				const distinct = new Set(tools.map((given) => JSON.stringify([given.prefix, given.name])))
				expect(named).toHaveLength(distinct.size)
				expect(new Set(named.map((names) => names.model)).size).toBe(named.length)
				expect(new Set(named.map((names) => names.script)).size).toBe(named.length)
				expect(
					new Set(named.map((names) => JSON.stringify([names.prefix, names.public]))).size,
				).toBe(named.length)
				for (const names of named) {
					expect(names.model).toMatch(MODEL_TOOL_NAME)
					expect(names.script).toBe(toCodemodeIdentifier(names.model))
					expect(names.public.length).toBeGreaterThan(0)
					expect(names.public.length).toBeLessThanOrEqual(MAX_PUBLIC_TOOL_NAME_LENGTH)
				}
				const byTool = (all: ReadonlyArray<ToolNames>) =>
					new Map(all.map((names) => [JSON.stringify([names.prefix, names.name]), names]))
				expect(byTool(assignToolNames(tools.toReversed()))).toEqual(byTool(named))
			}),
		)
	})

	it("lets every custom tool keep its name, and gives way to it whatever else is offered", () => {
		const custom = fc.record({
			prefix: fc.constant(""),
			name: fc.oneof(
				fc.constantFrom("find-item", "find_item", "mcp-_docs__find", "lookup"),
				fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/u).filter((name) => !name.startsWith("mcp__")),
			),
			kept: fc.constant(true),
		})
		const server = fc.record({
			prefix: fc.constantFrom("mcp__docs__", "mcp__my-docs__"),
			name: fc.oneof(
				fc.constantFrom("find", "find-item", "find_item", "x".repeat(300)),
				fc.string({ maxLength: 12 }),
			),
		})
		fc.assert(
			fc.property(
				fc.uniqueArray(custom, {
					maxLength: 8,
					selector: (tool) => toCodemodeIdentifier(tool.name),
				}),
				fc.array(server, { maxLength: 16 }),
				(customs, servers) => {
					const named = assignToolNames([...servers, ...customs])
					const kept = named.filter((names) => names.kept === true)
					expect(kept.map((names) => names.model).toSorted()).toEqual(
						customs.map((tool) => tool.name).toSorted(),
					)
					for (const names of kept) {
						expect(names.public).toBe(names.name)
					}
					expect(new Set(named.map((names) => names.model)).size).toBe(named.length)
					expect(new Set(named.map((names) => names.script)).size).toBe(named.length)
					const byTool = (all: ReadonlyArray<ToolNames>) =>
						new Map(all.map((names) => [JSON.stringify([names.prefix, names.name]), names]))
					expect(byTool(assignToolNames([...customs, ...servers].toReversed()))).toEqual(
						byTool(named),
					)
				},
			),
		)
	})

	it("names a server's tool apart from a custom tool a script would spell the same", () => {
		const tools = { status: "listed" as const, tools: [descriptor("find")] }
		const plain = mcpRegistry([{ binding, tools }])
		expect([...plain.byName.keys()]).toEqual(["mcp__docs__find"])
		const beside = mcpRegistry(
			[{ binding, tools }],
			[
				{
					type: "custom",
					name: "mcp-_docs__find",
					description: "The caller's own",
					input_schema: { type: "object" },
				},
			],
		)
		const [name] = [...beside.byName.keys()]
		expect(name).not.toBe("mcp__docs__find")
		expect(toCodemodeIdentifier(name ?? "")).not.toBe(toCodemodeIdentifier("mcp-_docs__find"))
		expect(beside.toolOf(name ?? "")).toMatchObject({ server: "docs", tool: "find" })
	})

	it("gives the model a result that came only as a structured value, and a script the value itself", async () => {
		const value = { rows: [{ id: 1 }], total: 1 }
		const run = async (tool: McpToolDescriptor, outcome: McpCallOutcome) => {
			const tools = { status: "listed" as const, tools: [tool] }
			const registry = mcpRegistry([{ binding, tools }])
			const [registration] = mcpExtension(binding, tools, registry, async () => outcome).tools ?? []
			return registration!.execute({}, {} as never, {} as never)
		}
		const only = { ok: true as const, content: [], structuredContent: value, isError: false }
		expect(await run(descriptor("lookup"), only)).toEqual({
			output: [{ type: "text", text: JSON.stringify(value) }],
			isError: false,
			details: published([JSON.stringify(value)]),
		})
		expect(await run({ ...descriptor("lookup"), outputSchema: { type: "object" } }, only)).toEqual({
			output: [{ type: "text", text: JSON.stringify(value) }],
			isError: false,
			details: published([JSON.stringify(value)]),
			structuredOutput: value,
		})
		expect(
			await run(descriptor("lookup"), {
				...only,
				content: [{ type: "text", text: "one row" }],
			}),
		).toMatchObject({ output: [{ type: "text", text: "one row" }] })
		const huge = await run(descriptor("lookup"), {
			...only,
			structuredContent: { text: "x".repeat(MODEL_TEXT_LIMITS.maxBytes * 2) },
		})
		const [block] = "output" in huge ? (huge.output ?? []) : []
		expect(block?.type === "text" && block.text.length).toBeLessThan(MODEL_TEXT_LIMITS.maxBytes * 2)
		const dropped = await run(
			{ ...descriptor("lookup"), outputSchema: { type: "object" } },
			{ ok: true, content: [{ type: "text", text: "left out" }], isError: true },
		)
		expect(dropped).toEqual({
			output: [{ type: "text", text: "left out" }],
			isError: true,
			details: published(["left out"]),
		})
	})

	it("saves large model results under the admitted turn while nested tools retain their data", async () => {
		const value = { report: "a".repeat(4097) }
		const caption = { type: "text" as const, text: "One report." }
		const tools = {
			status: "listed" as const,
			tools: [{ ...descriptor("report"), outputSchema: { type: "object" } }],
		}
		const registry = mcpRegistry([{ binding, tools }])
		const signal = new AbortController().signal
		let turn = 7
		let saves = 0
		const [tool] =
			mcpExtension(
				binding,
				tools,
				registry,
				async () => {
					turn = 8
					return { ok: true, content: [caption], structuredContent: value, isError: false }
				},
				"MCP server",
				{
					admittedTurn: () => turn,
					acceptsImages: () => true,
					saveFiles: async (files, originTurn, taskId, active) => {
						saves++
						expect([originTurn, taskId, active]).toEqual([7, 12, signal])
						expect(files).toEqual([{ name: "structured.json", content: JSON.stringify(value) }])
						return true
					},
				},
			).tools ?? []
		const execute = (kind: "model" | "nested") =>
			tool!.execute(
				{},
				{
					taskId: 12,
					getTask: async () => ({ input: { kind } }),
					agent: async () => ({ model: { provider: "openai", modelId: "gpt-4o" } }),
				} as never,
				{ abortSignal: signal } as never,
			)
		expect(await execute("model")).toEqual({
			output: [
				{
					type: "text",
					text: "Structured tool result: /workspace/.checkfu/tool-results/7/12/structured.json",
				},
				caption,
			],
			isError: false,
			details: published([caption.text]),
			structuredOutput: value,
		})
		expect(await execute("nested")).toEqual({
			output: [caption],
			isError: false,
			details: published([caption.text]),
			structuredOutput: value,
		})
		expect(saves).toBe(1)
	})

	it.each([
		{ name: "an 80 KB answer whole", issues: 1120, size: 80_000 },
		{ name: "a 150 KB answer cut", issues: 2100, size: 150_000 },
	])("publishes $name while the model reads the saved file", async ({ issues, size }) => {
		const text = JSON.stringify(
			Array.from({ length: issues }, (_, index) => ({
				number: index + 1,
				title: "Crash on start",
				state: "open",
				labels: ["bug"],
			})),
		)
		const kept = Math.min(text.length, MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH)
		expect(text.length).toBeGreaterThan(size)
		expect(text.length).toBeLessThan(size * 1.02)
		const tools = { status: "listed" as const, tools: [descriptor("list_issues")] }
		const saved: Array<{ name: string; content: unknown }> = []
		const [tool] =
			mcpExtension(
				binding,
				tools,
				mcpRegistry([{ binding, tools }]),
				async () => ({ ok: true, content: [{ type: "text", text }], isError: false }),
				"MCP server",
				{
					admittedTurn: () => 7,
					acceptsImages: () => true,
					saveFiles: async (files) => {
						saved.push(...files)
						return true
					},
				},
			).tools ?? []
		const result = await tool!.execute(
			{},
			{
				taskId: 12,
				getTask: async () => ({ input: { kind: "model" } }),
				agent: async () => ({ model: { provider: "openai", modelId: "gpt-4o" } }),
			} as never,
			{ abortSignal: new AbortController().signal } as never,
		)
		const path = "/workspace/.checkfu/tool-results/7/12/content.json"
		expect(saved).toEqual([{ name: "content.json", content: text }])
		expect(result.details).toEqual(
			published([text.slice(0, kept)], ...(kept < text.length ? [true as const] : [])),
		)
		const [pointer, note] = result.output ?? []
		expect(pointer).toEqual({
			type: "text",
			text: `Full tool result (${text.length} bytes): ${path}`,
		})
		expect(note?.type === "text" && note.text).toContain(
			`saved at ${path}; read it with read or jq`,
		)
	})

	const before = { type: "text", text: "Before the report." } as const
	const after = { type: "text", text: "After the report." } as const
	const gif = (red: number) => {
		const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")
		bytes[13] = red
		return {
			part: { type: "image", mimeType: "image/gif", data: bytes.toString("base64") } as const,
			content: Uint8Array.from(bytes),
		}
	}
	const first = gif(0)
	const second = gif(255)
	const unsupported = { ...first.part, mimeType: "image/tiff" }

	it.each([
		{
			name: "captions before images",
			content: [before, first.part, after, second.part],
			kept: [before, first.part, after, second.part],
			names: ["2.gif", "4.gif"],
		},
		{
			name: "first image and last caption",
			content: [first.part, before, second.part, after],
			kept: [first.part, before, second.part, after],
			names: ["1.gif", "3.gif"],
		},
		{
			name: "an unsupported image",
			content: [before, first.part, unsupported, after, second.part],
			kept: [before, first.part, after, second.part],
			names: ["2.gif", "5.gif"],
			omitted: true,
		},
		{
			name: "a refused save",
			content: [before, first.part, after, second.part],
			kept: [before, after],
			names: ["2.gif", "4.gif"],
			refused: true,
		},
		{
			name: "only text",
			content: [before, after],
			kept: [before, after],
			names: [],
		},
	])(
		"preserves interleaved tool results with $name",
		async ({ content, kept, names, omitted, refused }) => {
			const value = { reports: 2 }
			const tools = {
				status: "listed" as const,
				tools: [{ ...descriptor("report"), outputSchema: { type: "object" } }],
			}
			const signal = new AbortController().signal
			let saves = 0
			const [tool] =
				mcpExtension(
					binding,
					tools,
					mcpRegistry([{ binding, tools }]),
					async () => ({ ok: true, content, structuredContent: value, isError: false }),
					"MCP server",
					{
						admittedTurn: () => 7,
						acceptsImages: () => true,
						saveFiles: async (files, turn, taskId, active) => {
							saves++
							expect([turn, taskId, active]).toEqual([7, 12, signal])
							expect(files).toEqual([
								{ name: names[0], content: first.content },
								{ name: names[1], content: second.content },
							])
							return refused !== true
						},
					},
				).tools ?? []
			const execute = (kind: "model" | "nested") =>
				tool!.execute(
					{},
					{
						taskId: 12,
						getTask: async () => ({ input: { kind } }),
						agent: async () => ({ model: { provider: "openai", modelId: "gpt-4o" } }),
					} as never,
					{ abortSignal: signal } as never,
				)
			const references =
				refused === true
					? ["The tool result files could not be saved in the workspace."]
					: names.map((name) => `Tool result image: /workspace/.checkfu/tool-results/7/12/${name}`)
			const notice = "[1 tool result images exceeded the supported limits.]"
			const events = published(
				content.map((part) => (part.type === "text" ? part.text : `[${part.mimeType} image]`)),
				...(names.length === 0 ? [] : [true as const]),
			)
			expect(await execute("model")).toEqual({
				output: [
					...[
						...references,
						...(omitted === true ? [notice] : []),
						`Structured tool result: ${JSON.stringify(value)}`,
					].map((text) => ({ type: "text", text })),
					...kept,
				],
				isError: refused === true,
				details: events,
				...(refused === true ? {} : { structuredOutput: value }),
				...(omitted === true || refused === true
					? {
							diagnostics: [
								{ severity: "warn", code: "truncated", message: "The tool result was truncated." },
							],
						}
					: {}),
			})
			expect(await execute("nested")).toEqual({
				output: content,
				isError: false,
				details: events,
				structuredOutput: value,
			})
			expect(saves).toBe(names.length === 0 ? 0 : 1)
		},
	)

	it("gives a model without image input only the saved image's path", async () => {
		const tools = { status: "listed" as const, tools: [descriptor("report")] }
		const asked: Array<string> = []
		const [tool] =
			mcpExtension(
				binding,
				tools,
				mcpRegistry([{ binding, tools }]),
				async () => ({ ok: true, content: [before, first.part], isError: false }),
				"MCP server",
				{
					admittedTurn: () => 7,
					acceptsImages: (provider, modelId) => {
						asked.push(`${provider}/${modelId}`)
						return false
					},
					saveFiles: async () => true,
				},
			).tools ?? []
		const result = await tool!.execute(
			{},
			{
				taskId: 12,
				getTask: async () => ({ input: { kind: "model" } }),
				agent: async () => ({ model: { provider: "deepseek", modelId: "deepseek-chat" } }),
			} as never,
			{ abortSignal: new AbortController().signal } as never,
		)
		expect(asked).toEqual(["deepseek/deepseek-chat"])
		expect(result).toMatchObject({
			output: [
				{ type: "text", text: "Tool result image: /workspace/.checkfu/tool-results/7/12/2.gif" },
				before,
			],
			isError: false,
		})
		expect(JSON.stringify(result)).not.toContain(first.part.data)
	})

	it("tells the model why a server's tools are missing, without hiding the other servers'", () => {
		const other = {
			name: "files",
			url: "https://files.mcp.example/mcp",
			credential_id: null,
			vault_id: null,
		}
		const servers = [
			{
				binding,
				tools: { status: "unavailable" as const, reason: "its tool list is too large" },
			},
			{ binding: other, tools: { status: "listed" as const, tools: [descriptor("read")] } },
		]
		const registry = mcpRegistry(servers)
		const [docs, files] = servers.map((server) =>
			mcpExtension(server.binding, server.tools, registry, async () => ({
				ok: false,
				kind: "connection",
				message: "unused",
			})),
		)
		expect(docs?.tools).toEqual([])
		expect(docs?.namespace?.description).toContain("its tool list is too large")
		expect(files?.tools?.map((tool) => tool.name)).toEqual(["mcp__files__read"])
	})
})
