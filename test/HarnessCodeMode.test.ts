import { runInNewContext } from "node:vm"
import type { WorkspaceModuleCallContext, WorkspaceRuntimeValue } from "@cloudflare/computer"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"
import { MAX_STORE_VALUE_CHARS } from "@earendil-works/pi-codemode/portable"
import * as Schema from "effect/Schema"
import { beforeEach, expect, it, vi } from "vitest"
import { withHarnessCodeMode } from "../src/Harness/HarnessCodeMode.ts"
import { openCustomHarness } from "../src/Harness/CustomHarness.ts"
import type { ConnectorDiscovery } from "../src/Harness/ConnectorSearch.ts"
import type { HarnessToolDeclaration, HarnessToolOutcome } from "../src/Harness/HarnessTools.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import { MCP_CONNECTION_FAILED } from "../src/Harness/TurnContract.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../src/Protocol/SessionFields.ts"
import { SCRIPT_LIMITS } from "../src/Workspace/CodeModeLimits.ts"

type ScriptInput = {
	readonly id: string
	readonly input: WorkspaceRuntimeValue
	readonly metadata: Readonly<Record<string, string>>
}
type ScriptResult = {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
	readonly value: Schema.Json
}

const { runScript, getCompletedScript } = vi.hoisted(() => ({
	runScript:
		vi.fn<
			(
				invoke: (name: string) => Promise<WorkspaceRuntimeValue | undefined>,
				source: string,
				input: ScriptInput,
				describe: (name: string) => Promise<WorkspaceRuntimeValue | undefined>,
			) => Promise<ScriptResult>
		>(),
	getCompletedScript: vi.fn<(id: string) => ScriptResult | undefined>(() => undefined),
}))

type Invoke = (
	args: ReadonlyArray<WorkspaceRuntimeValue>,
	context: Pick<WorkspaceModuleCallContext, "callId" | "execution" | "signal">,
) => Promise<WorkspaceRuntimeValue | undefined>
type Backend = {
	readonly modules: {
		readonly "codemode:checkfu": { readonly invoke: Invoke; readonly describe: Invoke }
	}
}

vi.mock("@cloudflare/computer/backends/codemode", () => ({
	CodemodeBackend: class {
		readonly options: Backend
		constructor(options: Backend) {
			this.options = options
		}
	},
}))

vi.mock("@cloudflare/computer", () => ({
	isWorkspaceError: (error: unknown) => error === missing,
	Workspace: class {
		readonly runtime
		constructor({ backends: [backend] }: { readonly backends: readonly [{ options: Backend }] }) {
			const handle = (result: () => Promise<ScriptResult>) => ({
				result,
				kill: async () => undefined,
				[Symbol.dispose]: () => undefined,
			})
			this.runtime = {
				getExec: async (id: string) => {
					const completed = getCompletedScript(id)
					if (completed === undefined) {
						throw missing
					}
					return handle(async () => completed)
				},
				exec: (source: string, input: ScriptInput) =>
					handle(() =>
						runScript(
							(name) =>
								backend.options.modules["codemode:checkfu"].invoke([name, {}], {
									execution: { id: input.id, metadata: input.metadata },
									callId: "lookup",
									signal: new AbortController().signal,
								}),
							source,
							input,
							(name) =>
								backend.options.modules["codemode:checkfu"].describe([name], {
									execution: { id: input.id, metadata: input.metadata },
									callId: "describe",
									signal: new AbortController().signal,
								}),
						),
					),
			}
		}
	},
}))

const missing = { code: "ENOENT" }
const storeKey = "harness-codemode-store"
const request: HarnessTurnRequest = {
	harness: "custom",
	operationId: "turn:1",
	turn: 1,
	provider: "custom",
	modelId: "fixture",
	system: null,
	text: "Read the report.",
	unpublishedOperationIds: [],
}
const report = {
	name: "report",
	description: "Read the report.",
	parameters: { type: "object" },
} as const
const storageOf = (
	state: Map<string, unknown>,
	writes: Array<unknown>,
	beforePut: ((key: string, value: unknown) => void) | undefined,
) => ({
	kv: {
		get: <T>(key: string) => state.get(key) as T | undefined,
		put: (key: string, value: unknown) => {
			beforePut?.(key, value)
			if (key === storeKey) {
				writes.push(value)
			}
			state.set(key, value)
		},
	},
	transactionSync: <A>(perform: () => A) => {
		const before = new Map(state)
		const count = writes.length
		try {
			return perform()
		} catch (error) {
			state.clear()
			for (const [key, value] of before) {
				state.set(key, value)
			}
			writes.length = count
			throw error
		}
	},
	sync: async () => {},
})
const output = (text: string): HarnessToolOutcome => ({
	kind: "result",
	result: { content: [{ type: "text", text }], isError: false },
})

const scripted = (value: Schema.Json): ScriptResult => ({
	exitCode: 0,
	stdout: "",
	stderr: "",
	value,
})
const withValue = (value: string) => scripted({ value, storeWrites: { set: {}, delete: [] } })
const jsonValue = Schema.decodeUnknownSync(Schema.Json)
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

beforeEach(() => {
	runScript.mockReset()
	getCompletedScript.mockReset()
})

const executeGeneratedModule = async (
	invoke: Parameters<typeof runScript>[0],
	source: string,
	{ input }: ScriptInput,
	describe: Parameters<typeof runScript>[3],
) => {
	const body = source
		.replace(/^\s*import \{ describe, invoke \} from "codemode:checkfu";\nexport default /u, "")
		.trimEnd()
		.replace(/;$/u, "")
	const run = runInNewContext(`(input) => (${body})(JSON.parse(input))`, {
		invoke,
		describe,
		structuredClone,
	}) as (input: string) => Promise<Schema.Json>
	try {
		const value = jsonValue(await run(JSON.stringify(input)))
		const json = JSON.stringify(value)
		const bytes = new TextEncoder().encode(json).length
		return bytes > SCRIPT_LIMITS.resultBytes
			? { exitCode: 1, stdout: "", stderr: "The runtime result exceeds the limit.", value: null }
			: scripted(parseJson(json))
	} catch {
		return { exitCode: 1, stdout: "", stderr: "The script failed.", value: null }
	}
}

const makeFixture = (
	result: HarnessToolOutcome,
	options: {
		readonly allowed?: boolean
		readonly data?: Map<string, unknown>
		readonly declaration?: HarnessToolDeclaration
		readonly connectors?: ReadonlyArray<HarnessToolDeclaration>
		readonly connections?: ReadonlyArray<ConnectorDiscovery>
		readonly beforePut?: (key: string, value: unknown) => void
	} = {},
) => {
	const data = options.data ?? new Map<string, unknown>()
	const writes: Array<unknown> = []
	const storage = storageOf(data, writes, options.beforePut)
	const calls = turnCalls()
	const actions = makeHarnessToolActions(
		storage,
		() => false,
		() => calls,
	)
	const execute = vi.fn(async () =>
		result.kind === "result"
			? { ...result.result, ...(result.truncated === true ? { truncated: true as const } : {}) }
			: { content: [], isError: true },
	)
	const call = vi.fn<ReturnType<typeof withHarnessCodeMode>["call"]>(
		(request, call, signal, visibility) =>
			result.kind === "paused"
				? Promise.resolve(result)
				: actions.invoke(
						request,
						call,
						{ name: report.name, server: "fixture", awaits: null, execute },
						signal,
						visibility,
					),
	)
	const declared = options.declaration ?? report
	const list = async () => options.connectors ?? [declared]
	const host = withHarnessCodeMode({
		host: {
			list,
			connectorCatalog: async () => ({
				tools: options.connectors ?? [declared],
				connections: options.connections ?? [],
				canDescribe: true,
			}),
			describeConnector: async (_request, name) => {
				const tool = (options.connectors ?? [declared]).find((candidate) => candidate.name === name)
				return tool === undefined
					? undefined
					: { name, input_schema: Schema.decodeUnknownSync(Schema.JsonObject)(tool.parameters) }
			},
			listAutomaticallyAllowed: async () => (options.allowed === false ? [] : [declared]),
			call,
		},
		storage: storage as Parameters<typeof withHarnessCodeMode>[0]["storage"],
		actions,
		readRequest: (operationId) => (operationId === request.operationId ? request : undefined),
		loader: () => ({
			load: () => {
				throw new Error("Expected the deterministic executor.")
			},
		}),
	})
	const run = (
		id: string,
		code = "return await tools.report({})",
		signal = new AbortController().signal,
	) => host.call(request, { id, name: "codemode", arguments: { code } }, signal)
	return { call, data, execute, host, run, writes }
}

it("honors built-in script permissions while preserving the connector catalog", async () => {
	const { host, call } = makeFixture(output("unused"))
	const stopped = { ...request, builtins: { tools: { codemode: { enabled: false } } } }
	const script = { id: "script", name: "codemode", arguments: { code: "return 1" } }
	expect((await host.list(stopped)).map(({ name }) => name)).not.toContain("codemode")
	expect((await host.list(stopped)).map(({ name }) => name)).toContain(report.name)
	await expect(host.call(stopped, script, new AbortController().signal)).resolves.toMatchObject({
		kind: "result",
		result: { isError: true },
	})

	const asking = {
		...request,
		builtins: { tools: { codemode: { policy: "always_ask" as const } } },
	}
	expect((await host.list(asking)).map(({ name }) => name)).toContain("codemode")
	await expect(
		host.call(asking, script, new AbortController().signal, "private"),
	).resolves.toMatchObject({ kind: "result", result: { isError: true } })
	await expect(host.call(asking, script, new AbortController().signal)).resolves.toMatchObject({
		kind: "paused",
		action: { name: "codemode", awaits: "confirmation", mcp_server_name: "builtin" },
	})
	expect(call).not.toHaveBeenCalled()
})

it("offers tool search when the admitted connector yields no tools", async () => {
	const reason = "its tools could not be listed (The MCP server refused the request (403).)"
	const connections = [
		{ name: "reading", status: "unavailable", reason, error_type: MCP_CONNECTION_FAILED },
	] as const
	const { host, call } = makeFixture(output("unused"), { connectors: [], connections })
	const admitted: HarnessTurnRequest = {
		...request,
		mcp: {
			servers: [
				{
					name: "reading",
					url: "https://reading.example/mcp",
					vault_id: null,
					credential_id: null,
				},
			],
			networking: null,
		},
	}
	await expect(host.list(admitted)).resolves.toEqual(
		expect.arrayContaining([expect.objectContaining({ name: "tool_search" })]),
	)
	await expect(
		host.call(
			admitted,
			{ id: "search", name: "tool_search", arguments: { query: "reading" } },
			new AbortController().signal,
		),
	).resolves.toMatchObject(
		output(
			JSON.stringify({
				items: [],
				connections: [{ name: "reading", status: "unavailable", reason }],
				message:
					"No matching tools found. Search with one or two keywords from the tool's purpose, or a server name to list its tools.",
				nextOffset: null,
			}),
		),
	)
	expect(call).not.toHaveBeenCalled()
})

it("ranks exact callable names and pages whole summaries without invoking tools", async () => {
	const connections = [
		{ name: "reading", status: "listed" },
		{ name: "empty", status: "empty" },
		{ name: "offline", status: "unavailable", reason: "its tool list could not be read" },
	] as const
	const exact = "mcp__reading__entry3"
	const connectors = Array.from({ length: 32 }, (_, index) => ({
		...report,
		name: `mcp__reading__entry${index}`,
		description: `Read ${exact} ${"📘".repeat(300)}`,
	}))
	const { host, call } = makeFixture(output("unused"), { connectors, connections })
	const page = async (id: string, query: string, offset = 0) => {
		const response = await host.call(
			request,
			{ id, name: "tool_search", arguments: { query, offset, limit: 32 } },
			new AbortController().signal,
		)
		expect(response.kind).toBe("result")
		if (response.kind !== "result" || response.result.content[0]?.type !== "text") {
			throw new Error("Expected a text search result.")
		}
		const { text } = response.result.content[0]
		expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
			MAX_TOOL_RESULT_TEXT_LENGTH,
		)
		return Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Struct({
					items: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
					connections: Schema.Array(
						Schema.Struct({
							name: Schema.String,
							status: Schema.String,
							reason: Schema.optionalKey(Schema.String),
						}),
					),
					nextOffset: Schema.NullOr(Schema.Int),
				}),
			),
		)(text)
	}

	const match = await page("exact", exact)
	expect(match.items[0]?.name).toBe(exact)
	const first = await page("first", "reading")
	expect(first.connections).toEqual(connections)
	expect(first.nextOffset).toBe(first.items.length)
	if (first.nextOffset === null) {
		throw new Error("Expected the response budget to require a second page.")
	}
	const second = await page("second", "reading", first.nextOffset)
	expect([...first.items, ...second.items].map(({ name }) => name)).toEqual(
		connectors.map(({ name }) => name),
	)
	expect(second.nextOffset).toBeNull()
	expect(call).not.toHaveBeenCalled()
})

it("bounds large connector declarations and describes an exact tool without dispatching it", async () => {
	const parameters: HarnessToolDeclaration["parameters"] = {
		type: "object",
		properties: { order: { type: "string", description: "📦".repeat(140) } },
		required: ["order"],
		additionalProperties: false,
	}
	const connectors = ["warehouse", "dispatch"].flatMap((server) =>
		Array.from({ length: 32 }, (_, index) => ({
			name: `mcp__${server}__order${index}`,
			description: `Read order ${index}.`,
			parameters,
		})),
	)
	const { host, call } = makeFixture(output("delivered"), { connectors })
	const offered = await host.list(request)
	const bytes = new TextEncoder().encode(JSON.stringify(offered)).length
	expect(bytes).toBeLessThanOrEqual(32 * 1024)
	expect(offered.map(({ name }) => name)).toEqual([
		"codemode",
		"tool_search",
		"mcp__describe_tool",
		"mcp__call_tool",
	])
	const target = "mcp__dispatch__order23"
	const signal = new AbortController().signal
	await expect(
		host.call(
			request,
			{ id: "describe", name: "mcp__describe_tool", arguments: { name: target } },
			signal,
		),
	).resolves.toMatchObject(output(JSON.stringify({ name: target, input_schema: parameters })))
	expect(call).not.toHaveBeenCalled()
	const args = { order: "shipping-23" }
	await expect(
		host.call(
			request,
			{ id: "deliver", name: "mcp__call_tool", arguments: { name: target, arguments: args } },
			signal,
			"private",
		),
	).resolves.toMatchObject(output("delivered"))
	expect(call).toHaveBeenCalledExactlyOnceWith(
		request,
		{ id: "deliver", name: target, arguments: args },
		signal,
		"private",
	)
})

it("keeps a custom harness cursor bounded while recovering an exact connector call", async () => {
	const target = { ...report, name: "mcp__shipping__report" }
	const connectors = [
		target,
		...Array.from({ length: 48 }, (_, index) => ({
			...report,
			name: `mcp__shipping__entry${index}`,
			description: "Archived report. ".repeat(90),
		})),
	]
	const { call, host } = makeFixture(output("delivered"), { connectors })
	const state = new Map<string, unknown>()
	const runtime = storageOf(state, [], undefined)
	const version = 1
	const send = vi.fn<typeof fetch>()
	const sendCall = (id: string, name: string, args: Schema.JsonObject) =>
		Response.json({ version, type: "tool_call", id, name, arguments: args })
	send
		.mockResolvedValueOnce(sendCall("schema", "mcp__describe_tool", { name: target.name }))
		.mockResolvedValueOnce(sendCall("send", "mcp__call_tool", { name: target.name, arguments: {} }))
		.mockResolvedValueOnce(Response.json({ version, type: "reply", text: "Ready." }))
	const approval = {
		tool_use_id: "tu_1_2",
		awaits: "confirmation" as const,
		name: "report",
		mcp_server_name: "shipping",
		input: {},
	}
	call.mockResolvedValueOnce({ kind: "paused", action: approval })
	const open = () =>
		openCustomHarness({
			ctx: { id: { name: "sess_fixture" }, storage: { ...runtime, setAlarm: async () => {} } },
			first: request,
			tools: host,
			history: () => [],
			restoreWorkspace: () => {},
			endpoint: "https://harness.example/step",
			token: "fixture",
			send,
		})
	const signal = new AbortController().signal
	expect(await open().settle(request, signal)).toEqual({ ok: "paused", calls: [approval] })
	const saved = JSON.stringify(Array.from(state.values()))
	expect(new TextEncoder().encode(saved).byteLength).toBeLessThan(32 * 1024)
	expect(saved).not.toContain(connectors[1]!.description)
	const read = JSON.parse(String(send.mock.calls[1]?.[1]?.body))
	expect(read).toMatchObject({
		tool_results: [
			{
				id: "schema",
				text: JSON.stringify({ name: target.name, input_schema: target.parameters }),
			},
		],
	})
	expect(await open().settle(request, signal)).toMatchObject({
		ok: true,
		reply: { text: "Ready." },
	})
	expect(send).toHaveBeenCalledTimes(3)
	expect(call.mock.calls.map(([, tool]) => tool)).toEqual([
		{ id: "send", name: target.name, arguments: {} },
		{ id: "send", name: target.name, arguments: {} },
	])
})

it("describes and returns the HTTP text fallback in a script", async () => {
	const text = "HTTP 202\n\nQueued."
	runScript.mockImplementation(executeGeneratedModule)
	const { run, execute } = makeFixture(output(text), {
		declaration: {
			...report,
			outputSchema: { type: "object", properties: { id: { type: "number" } } },
			structuredOutputOptional: true,
		},
	})
	const result = await run(
		"report",
		'return (await describeTool("report")).includes("| string") + ": " + await tools.report({})',
	)
	expect(result).toMatchObject(output(`true: ${text}`))
	expect(execute).toHaveBeenCalledOnce()
})

it.each([
	{ label: "text failure", isError: true, expected: "caught: Report unavailable." },
	{
		label: "structured failure",
		isError: true,
		structuredOutput: { status: "unavailable" },
		expected: "caught: Report unavailable.",
	},
	{
		label: "structured spill failure",
		isError: true,
		structuredOutput: { status: "ready" },
		text: "The tool result files could not be saved in the workspace.",
		truncated: true,
		expected:
			"caught: The tool result files could not be saved in the workspace.\n[Tool result truncated.]",
	},
	{
		label: "structured success",
		isError: false,
		structuredOutput: { status: "ready" },
		expected: 'continued: {"status":"ready"}',
	},
	{ label: "false", isError: false, structuredOutput: false, expected: "continued: false" },
	{ label: "zero", isError: false, structuredOutput: 0, expected: "continued: 0" },
	{ label: "null", isError: false, structuredOutput: null, expected: "continued: null" },
] as const)("preserves $label at the script boundary", async (scenario) => {
	let data: Map<string, unknown>
	let replayData: Map<string, unknown> | undefined
	runScript.mockImplementation(async (invoke) => {
		try {
			return withValue("continued: " + JSON.stringify(await invoke("report")))
		} catch (error) {
			return withValue("caught: " + (error as Error).message)
		} finally {
			replayData = structuredClone(data)
		}
	})
	const result: HarnessToolOutcome = {
		kind: "result",
		result: {
			content: [{ type: "text", text: "text" in scenario ? scenario.text : "Report unavailable." }],
			isError: scenario.isError,
			...("structuredOutput" in scenario ? { structuredOutput: scenario.structuredOutput } : {}),
		},
		...("truncated" in scenario ? { truncated: scenario.truncated } : {}),
	}
	const first = makeFixture(result)
	data = first.data
	expect(await first.run("script")).toMatchObject(output(scenario.expected))
	expect(first.execute).toHaveBeenCalledOnce()
	if (replayData === undefined) {
		throw new Error("Expected a persisted action before the script completed.")
	}
	const reopened = makeFixture(result, { data: replayData })
	data = reopened.data
	expect(await reopened.run("script")).toMatchObject(output(scenario.expected))
	expect(reopened.call).toHaveBeenCalledOnce()
	expect(reopened.execute).not.toHaveBeenCalled()
})

it.each([false, true])("refuses tools that need approval (offered: %s)", async (allowed) => {
	runScript.mockImplementation(async (invoke) => {
		await expect(invoke("report")).rejects.toThrow(
			"Scripts can only call tools allowed without approval.",
		)
		return withValue("refused")
	})
	const fixture = makeFixture(
		{
			kind: "paused",
			action: {
				tool_use_id: "approval",
				awaits: "confirmation",
				name: "report",
				mcp_server_name: "fixture",
				input: {},
			},
		},
		{ allowed },
	)
	expect(await fixture.run("script")).toMatchObject(output("refused"))
	expect(fixture.call).toHaveBeenCalledTimes(allowed ? 1 : 0)
	expect(fixture.execute).not.toHaveBeenCalled()
})

it("does not return or write the unchanged store when running a read-only script", async () => {
	const text = "x".repeat(200 * 1024)
	const fixture = makeFixture(output("unused"))
	runScript.mockImplementation(executeGeneratedModule)
	await fixture.run("seed", `store("large", ${JSON.stringify(text)})`)
	expect(fixture.writes).toEqual([{ large: text }])
	const readOnly = 'return load("large").length'
	const small = 3
	const large = 330_000
	expect(await fixture.run("first-read", readOnly)).toMatchObject(output(String(text.length)))
	expect(await fixture.run("second-read", `return ${small}`)).toMatchObject(output(String(small)))
	expect.soft(fixture.writes).toHaveLength(1)
	for (const settled of runScript.mock.settledResults.slice(-2)) {
		if (settled.type !== "fulfilled") {
			throw new Error("Expected a completed runtime result.")
		}
		const { value } = settled.value
		expect.soft(new TextEncoder().encode(JSON.stringify(value)).length).toBeLessThan(100)
	}
	expect(await fixture.run("large-result", `return "x".repeat(${large})`)).toMatchObject({
		kind: "result",
		result: { isError: false },
	})
	expect(fixture.writes).toHaveLength(1)
})

it("loads copies and persists the value at the time the script calls store", async () => {
	runScript.mockImplementation(executeGeneratedModule)
	const previous = { existing: { titles: ["Orléans"] }, remove: "old", replace: "old" }
	const fixture = makeFixture(output("unused"), { data: new Map([[storeKey, previous]]) })
	const result = await fixture.run(
		"edit",
		`
		const report = load("existing")
		report.titles.push("東京")
		if (load("existing").titles.length !== 1) throw new Error("Loading changed the stored value.")
		store("existing", report)
		report.titles.push("札幌")
		store("remove", undefined)
		store("replace", "new")
		store("number", 0)
		return load("existing").titles.length
	`,
	)
	expect(result).toMatchObject(output("2"))
	expect(fixture.writes).toEqual([
		{ existing: { titles: ["Orléans", "東京"] }, replace: "new", number: 0 },
	])
	expect(await fixture.run("read", 'return load("existing").titles.join(", ")')).toMatchObject(
		output("Orléans, 東京"),
	)
	expect(fixture.writes).toHaveLength(1)
})

it("starts the next script with the previously queued script's committed store", async () => {
	const entered = Promise.withResolvers<void>()
	const held = Promise.withResolvers<void>()
	runScript.mockImplementation(executeGeneratedModule).mockImplementationOnce(async (...args) => {
		entered.resolve()
		await held.promise
		return executeGeneratedModule(...args)
	})
	const fixture = makeFixture(output("unused"))
	const first = fixture.run("first", 'store("edition", "東京"); return "saved"')
	await entered.promise
	const second = fixture.run(
		"second",
		'const edition = load("edition"); store("edition", edition); return edition',
	)
	held.resolve()
	expect(await first).toMatchObject(output("saved"))
	expect(await second).toMatchObject(output("東京"))
	expect(fixture.writes).toEqual([{ edition: "東京" }])
})

it("keeps the saved store after an oversized result, failed script, or cancellation", async () => {
	const previous = { existing: "x".repeat(200 * 1024) }
	const fixture = makeFixture(output("unused"), { data: new Map([[storeKey, previous]]) })
	runScript.mockImplementation(executeGeneratedModule)
	const tail = Math.ceil(SCRIPT_LIMITS.storeBytes / 9)
	for (const [id, code, text] of [
		[
			"store-limit",
			`store("extra", "漢".repeat(${tail})); return "ok"`,
			"The script’s saved values exceed the storage limit.",
		],
		[
			"result-limit",
			`store("discard", 1); return "x".repeat(${SCRIPT_LIMITS.resultBytes})`,
			"The runtime result exceeds the limit.",
		],
		["failed", 'store("discard", 1); throw new Error("failed")', "The script failed."],
	] as const) {
		expect(await fixture.run(id, code)).toMatchObject({
			kind: "result",
			result: { isError: true, content: [{ type: "text", text }] },
		})
	}
	const controller = new AbortController()
	runScript.mockImplementationOnce(async (...args) => {
		const completed = await executeGeneratedModule(...args)
		controller.abort()
		return completed
	})
	await expect(fixture.run("cancelled", 'store("discard", 1)', controller.signal)).rejects.toThrow()
	expect(await fixture.run("verify", 'return load("existing").length')).toMatchObject(
		output(String(previous.existing.length)),
	)
	expect(fixture.writes).toEqual([])
	expect(fixture.data.get(storeKey)).toEqual(previous)
})

it("rejects values that cannot be serialized with the same rules as Pi", async () => {
	runScript.mockImplementation(executeGeneratedModule)
	const previous = { empty: null, nested: { empty: null } }
	const fixture = makeFixture(output("unused"), { data: new Map([[storeKey, previous]]) })
	for (const [id, code] of [
		["bigint", 'store("empty", 1n); return "ok"'],
		["cycle", 'const item = {}; item.self = item; store("nested", item); return "ok"'],
		["function", 'store("new", () => undefined); return "ok"'],
	] as const) {
		expect(await fixture.run(id, code)).toMatchObject({
			kind: "result",
			result: { isError: true },
		})
	}
	expect(fixture.writes).toEqual([])
	expect(fixture.data.get(storeKey)).toEqual(previous)
	expect(
		await fixture.run("number", 'store("non-finite", NaN); return load("non-finite") === null'),
	).toMatchObject(output("true"))
	expect(fixture.data.get(storeKey)).toEqual({ ...previous, "non-finite": null })
})

it("rejects an oversized write inside the script before changing the saved value", async () => {
	runScript.mockImplementation(executeGeneratedModule)
	const fixture = makeFixture(output("unused"))
	expect(
		await fixture.run(
			"limit",
			`
				store("report", "original")
				try {
					store("report", "x".repeat(${MAX_STORE_VALUE_CHARS}))
					throw new Error("The oversized write was accepted.")
				} catch (error) {
					if (!(error instanceof RangeError)) throw error
				}
				return load("report")
			`,
		),
	).toMatchObject(output("original"))
	expect(fixture.writes).toEqual([{ report: "original" }])
})

it("commits a completed script with its action receipt and applies it once after interruption", async () => {
	runScript.mockImplementation(executeGeneratedModule)
	let fail = true
	const initial = makeFixture(output("unused"), {
		data: new Map([[storeKey, { chosen: "before", removed: "before" }]]),
		beforePut: (key, value) => {
			if (
				fail &&
				key.startsWith("harness-action:") &&
				typeof value === "object" &&
				value !== null &&
				"state" in value &&
				value.state === "finished"
			) {
				fail = false
				throw new Error("Receipt write interrupted.")
			}
		},
	})
	const first = `store("chosen", "first"); store("removed", undefined); return "first"`
	await expect(initial.run("first", first)).rejects.toThrow("Receipt write interrupted.")
	expect(initial.writes).toEqual([])
	expect(initial.data.get(storeKey)).toEqual({ chosen: "before", removed: "before" })
	const settled = runScript.mock.settledResults[0]
	if (settled?.type !== "fulfilled") {
		throw new Error("Expected a completed runtime result to resume.")
	}
	const saved = settled.value
	expect(saved.exitCode).toBe(0)

	const resumed = makeFixture(output("unused"), { data: structuredClone(initial.data) })
	getCompletedScript.mockImplementation((id) => (id === "script-1-1" ? saved : undefined))
	expect(await resumed.run("second", 'store("other", "second"); return "second"')).toMatchObject(
		output("second"),
	)
	expect(await resumed.run("first", first)).toMatchObject(output("first"))
	expect(await resumed.run("third", 'store("chosen", "third"); return "third"')).toMatchObject(
		output("third"),
	)
	expect(await resumed.run("first", first)).toMatchObject(output("first"))
	expect(resumed.writes).toEqual([
		{ chosen: "before", removed: "before", other: "second" },
		{ chosen: "first", other: "second" },
		{ chosen: "third", other: "second" },
	])
	expect(runScript.mock.calls.map(([, , { id }]) => id)).toEqual([
		"script-1-1",
		"script-1-2",
		"script-1-3",
	])
})

it("names unavailable connections in the script tool's description", async () => {
	const connections = [
		{ name: "linear", status: "unavailable", reason: "needs sign-in" },
		{ name: "docs", status: "listed" },
	] as const
	const { host } = makeFixture(output("unused"), { connections })
	const script = (await host.list(request)).find(({ name }) => name === "codemode")
	expect(script?.description).toMatch(/ Unavailable connections: linear \(needs sign-in\)\.$/u)
	const { host: healthy } = makeFixture(output("unused"))
	expect(
		(await healthy.list(request)).find(({ name }) => name === "codemode")?.description,
	).not.toContain("Unavailable connections")
})
