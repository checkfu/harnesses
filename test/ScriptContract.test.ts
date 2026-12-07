import { runInNewContext } from "node:vm"
import type { WorkspaceModuleCallContext, WorkspaceRuntimeValue } from "@cloudflare/computer"
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it, vi } from "vitest"
import { withHarnessCodeMode } from "../src/Harness/HarnessCodeMode.ts"
import type { HarnessToolDeclaration } from "../src/Harness/HarnessTools.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { loadToolSurface, withScriptBounds } from "../src/Pi/Codemode.ts"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { mcpExtension, mcpRegistry } from "../src/Pi/PiMcp.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { SCRIPT_LIMITS } from "../src/Workspace/CodeModeLimits.ts"

// Pi-only script globals: image(), exit() and describeNamespace(); no contract case needs them.
// Not observable from a script: maxOutputTokens (scripts here ask no model).
// Gap: outside Pi only each call's arguments are capped; the per-script total is Pi's alone.
const gaps: ReadonlyArray<readonly [RuntimeName, string]> = [
	["harness", "stops at the script argument limit"],
]

type Backend = {
	readonly maxCapabilityCalls: number
	readonly maxCapabilityRequestBytes: number
	readonly maxResultBytes: number
	readonly modules: {
		readonly "codemode:checkfu": Record<
			"invoke" | "describe",
			(
				args: ReadonlyArray<WorkspaceRuntimeValue>,
				context: Pick<WorkspaceModuleCallContext, "callId" | "execution" | "signal">,
			) => Promise<WorkspaceRuntimeValue | undefined>
		>
	}
}
type ScriptInput = {
	readonly id: string
	readonly input: WorkspaceRuntimeValue
	readonly metadata: Readonly<Record<string, string>>
}

vi.mock("@cloudflare/computer/backends/codemode", () => ({
	CodemodeBackend: class {
		readonly options: Backend
		constructor(options: Backend) {
			this.options = options
		}
	},
}))

const missing = { code: "ENOENT" }
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) ?? "").length

vi.mock("@cloudflare/computer", () => ({
	isWorkspaceError: (error: unknown) => error === missing,
	Workspace: class {
		readonly runtime
		constructor({
			backends: [{ options }],
		}: {
			readonly backends: readonly [{ options: Backend }]
		}) {
			const module = options.modules["codemode:checkfu"]
			const run = async (source: string, { id, input, metadata }: ScriptInput) => {
				let capabilityCalls = 0
				const capability =
					(name: "invoke" | "describe") =>
					async (...args: ReadonlyArray<WorkspaceRuntimeValue>) => {
						capabilityCalls += 1
						if (capabilityCalls > options.maxCapabilityCalls) {
							throw new Error("The script made too many capability calls.")
						}
						if (bytesOf(args) > options.maxCapabilityRequestBytes) {
							throw new Error("The capability request is too large.")
						}
						return module[name](args, {
							callId: `${name}-${capabilityCalls}`,
							execution: { id, metadata },
							signal: new AbortController().signal,
						})
					}
				const stdout: Array<string> = []
				const body = source
					.replace(
						/^\s*import \{ describe, invoke \} from "codemode:checkfu";\nexport default /u,
						"",
					)
					.trimEnd()
					.replace(/;$/u, "")
				const execute = runInNewContext(`(input) => (${body})(JSON.parse(input))`, {
					invoke: capability("invoke"),
					describe: capability("describe"),
					structuredClone,
					console: { log: (value: unknown) => stdout.push(String(value)) },
				}) as (input: string) => Promise<WorkspaceRuntimeValue>
				try {
					const value = await execute(JSON.stringify(input))
					return bytesOf(value) > options.maxResultBytes
						? { exitCode: 1, stdout: "", stderr: "The script result is too large.", value: null }
						: { exitCode: 0, stdout: stdout.join("\n"), stderr: "", value }
				} catch (error) {
					return { exitCode: 1, stdout: "", stderr: String(error), value: null }
				}
			}
			const handle = (result: Promise<unknown>) => ({
				result: () => result,
				kill: async () => undefined,
				[Symbol.dispose]: () => undefined,
			})
			this.runtime = {
				getExec: async () => {
					throw missing
				},
				exec: (source: string, input: ScriptInput) => handle(run(source, input)),
			}
		}
	},
}))

const wideProperties = Array.from({ length: 120 }, (_, index) => `prop_${index}`)
const wideSchema = {
	type: "object" as const,
	properties: Object.fromEntries(
		wideProperties.map((name) => [
			name,
			{ type: "string", description: `Filing field ${name}, kept as long as a real one.` },
		]),
	),
}
const tools = [
	{
		name: "search",
		description: "Search the docs.",
		inputSchema: { type: "object" as const, properties: { q: { type: "string" } } },
	},
	{ name: "wide", description: "File a wide report.", inputSchema: wideSchema },
	{ name: "deploy", description: "Deploy the docs.", inputSchema: { type: "object" as const } },
]
const allowed = new Set(["search", "wide"])
const answer = (name: string, args: unknown) => `result:${name}:${JSON.stringify(args)}`

type Runtime = (scripts: ReadonlyArray<string>) => Promise<ReadonlyArray<string>>

const pi: Runtime = async (scripts) => {
	const binding = {
		name: "docs",
		url: "https://docs.mcp.example/mcp",
		credential_id: null,
		vault_id: null,
	}
	const listed = { status: "listed" as const, tools }
	const mcp = mcpRegistry(
		[{ binding, tools: listed }],
		[
			{
				type: "mcp_toolset" as const,
				mcp_server_name: "docs",
				default_config: { permission_policy: { type: "always_ask" as const } },
				configs: [...allowed].map((name) => ({
					name,
					permission_policy: { type: "always_allow" as const },
				})),
			},
		],
	)
	const registry = createCheckfuRegistry()
	const surface = await loadToolSurface()
	for (const extension of surface(
		withScriptBounds(new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() })),
		[
			mcpExtension(binding, listed, mcp, async (_binding, tool, args) => ({
				ok: true,
				content: [{ type: "text", text: answer(tool.name, args) }],
				isError: false,
			})),
		],
	)) {
		registry.install(extension)
	}
	const models = makeScriptedPiModels(async (model, context) => {
		const last = context.messages.at(-1)
		if (last?.role === "toolResult") {
			const text = last.content.map((part) => (part.type === "text" ? part.text : "")).join("")
			return makeAssistantReply(model, null, text, 1, 1)
		}
		const prompt = last?.role === "user" ? last.content : ""
		const code =
			scripts[
				Number(
					typeof prompt === "string"
						? prompt
						: prompt.map((part) => (part.type === "text" ? part.text : "")).join(""),
				)
			]
		return {
			...makeAssistantReply(model, null, "", 1, 1),
			content: [
				{
					type: "toolCall" as const,
					id: "script",
					name: "codemode",
					arguments: { code: code ?? "" },
				},
			],
			stopReason: "toolUse" as const,
		}
	})
	const backend = await createInMemoryPiDurableBackend(models, 1, registry)
	try {
		const outputs: Array<string> = []
		for (const [index] of scripts.entries()) {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: `turn:${index + 1}`,
					unpublishedOperationIds: [],
					turn: index + 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: String(index),
				}),
			)
			outputs.push(outcome.ok === true ? outcome.reply.text : JSON.stringify(outcome))
		}
		return outputs
	} finally {
		await backend.close()
	}
}

const request: HarnessTurnRequest = {
	harness: "custom",
	operationId: "turn:1",
	turn: 1,
	provider: "custom",
	modelId: "fixture",
	system: null,
	text: "Run the script.",
	unpublishedOperationIds: [],
}

const harness: Runtime = async (scripts) => {
	const data = new Map<string, unknown>()
	const storage = {
		kv: {
			get: <T>(key: string) => data.get(key) as T | undefined,
			put: (key: string, value: unknown) => {
				data.set(key, value)
			},
		},
		transactionSync: <A>(perform: () => A) => perform(),
		sync: async () => {},
	}
	const calls = turnCalls()
	const actions = makeHarnessToolActions(
		storage,
		() => false,
		() => calls,
	)
	const declarations: ReadonlyArray<HarnessToolDeclaration> = tools.map((tool) => ({
		name: `mcp__docs__${tool.name}`,
		description: tool.description,
		parameters: tool.inputSchema,
	}))
	const host = withHarnessCodeMode({
		host: {
			list: async () => declarations,
			listAutomaticallyAllowed: async () =>
				declarations.filter(({ name }) => allowed.has(name.replace("mcp__docs__", ""))),
			connectorCatalog: async () => ({ tools: declarations, connections: [], canDescribe: true }),
			describeConnector: async () => undefined,
			call: (admitted, call, signal, visibility) =>
				actions.invoke(
					admitted,
					call,
					{
						name: call.name,
						server: "docs",
						awaits: null,
						execute: async (args) => ({
							content: [{ type: "text", text: answer(call.name.replace("mcp__docs__", ""), args) }],
							isError: false,
						}),
					},
					signal,
					visibility,
				),
		},
		storage: storage as Parameters<typeof withHarnessCodeMode>[0]["storage"],
		actions,
		readRequest: (operationId) => (operationId === request.operationId ? request : undefined),
		loader: () => ({
			load: () => {
				throw new Error("The contract runs scripts in node.")
			},
		}),
	})
	const outputs: Array<string> = []
	for (const [index, code] of scripts.entries()) {
		const outcome = await host.call(
			request,
			{ id: `script-${index}`, name: "codemode", arguments: { code } },
			new AbortController().signal,
		)
		outputs.push(
			outcome.kind === "result"
				? outcome.result.content.map((part) => ("text" in part ? part.text : "")).join("")
				: "paused",
		)
	}
	return outputs
}

const runtimes = { pi, harness } as const
type RuntimeName = keyof typeof runtimes

type Expected = string | { readonly not: string }
const cases: ReadonlyArray<{
	readonly name: string
	readonly scripts: ReadonlyArray<string>
	readonly expected: Expected | Record<RuntimeName, Expected>
}> = [
	{
		name: "calls a tool",
		scripts: ['return await tools.mcp__docs__search({ q: "alpha" })'],
		expected: answer("search", { q: "alpha" }),
	},
	{
		name: "lists tools",
		scripts: [
			"return ALL_TOOLS.map((tool) => tool.name).filter((name) => name.startsWith('mcp__docs__')).sort().join(',')",
		],
		// The one per-runtime exception: Pi keeps approval-required tools out of scripts structally;
		// the other harnesses list them with a description that says to call them directly.
		expected: {
			pi: "mcp__docs__search,mcp__docs__wide",
			harness: "mcp__docs__deploy,mcp__docs__search,mcp__docs__wide",
		},
	},
	{
		name: "describes a small tool",
		scripts: [
			'const text = String(await describeTool("mcp__docs__search")); return text.includes("q") ? "described" : text',
		],
		expected: "described",
	},
	{
		name: "describes a tool with a 10 KB schema in full",
		scripts: [
			`const text = String(await describeTool("mcp__docs__wide")); const missing = ${JSON.stringify(wideProperties)}.filter((name) => !text.includes(name)); return missing.length === 0 ? "every property" : "missing " + missing.join(",")`,
		],
		expected: "every property",
	},
	{
		name: "searches tools",
		scripts: ['return (await searchTools("search")).map((tool) => tool.name ?? tool).join(",")'],
		expected: "mcp__docs__search",
	},
	{
		name: "loads in a later script what an earlier one stored",
		scripts: ['store("kept", { n: 1 }); return "stored"', 'return JSON.stringify(load("kept"))'],
		expected: '{"n":1}',
	},
	{
		name: "prints with text()",
		scripts: ['text("printed by the script"); return "done"'],
		expected: "printed by the script",
	},
	{
		name: "stops at the tool call limit",
		scripts: [
			`for (let i = 0; i <= ${SCRIPT_LIMITS.toolCalls}; i++) await tools.mcp__docs__search({ q: "x" }); return "survived"`,
		],
		expected: { not: "survived" },
	},
	{
		name: "stops at the call argument limit",
		scripts: [
			`await tools.mcp__docs__search({ q: "x".repeat(${SCRIPT_LIMITS.callArgumentBytes}) }); return "survived"`,
		],
		expected: { not: "survived" },
	},
	{
		name: "stops at the script argument limit",
		scripts: [
			`for (let i = 0; i < 3; i++) await tools.mcp__docs__search({ q: "x".repeat(${Math.floor(SCRIPT_LIMITS.argumentBytes / 2.5)}) }); return "survived"`,
		],
		expected: { not: "survived" },
	},
	{
		name: "stops at the global call limit",
		scripts: [
			`for (let i = 0; i <= ${SCRIPT_LIMITS.globalCalls}; i++) await describeTool("mcp__docs__search"); return "survived"`,
		],
		expected: { not: "survived" },
	},
	{
		name: "refuses a result over the limit",
		scripts: [`return "survived" + "x".repeat(${SCRIPT_LIMITS.resultBytes})`],
		expected: { not: "survived" },
	},
	{
		name: "keeps the store within its limit",
		scripts: [
			`for (let i = 0; i < 8; i++) store("k" + i, "x".repeat(${Math.floor(SCRIPT_LIMITS.storeBytes / 6)})); return "stored"`,
			'return load("k7") === undefined ? "within" : "survived"',
		],
		expected: { not: "survived" },
	},
]

const expectedFor = (expected: Expected | Record<RuntimeName, Expected>, runtime: RuntimeName) =>
	typeof expected === "string" || "not" in expected ? expected : expected[runtime]

describe.each(Object.keys(runtimes) as Array<RuntimeName>)("script contract on %s", (runtime) => {
	it.each(cases)("$name", { timeout: 60_000 }, async ({ name, scripts, expected }) => {
		const gap = gaps.some(([where, what]) => where === runtime && what === name)
		const outputs = await runtimes[runtime](scripts)
		const last = outputs.at(-1) ?? ""
		const want = expectedFor(expected, runtime)
		const held = typeof want === "string" ? last.includes(want) : !last.includes(want.not)
		expect(held, last.slice(0, 500)).toBe(!gap)
	})
})

it("tells a script which listed tools need approval", async () => {
	const [listed] = await harness(["return JSON.stringify(ALL_TOOLS)"])
	const entries = Schema.decodeUnknownSync(
		Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
	)(JSON.parse(listed ?? "[]"))
	expect(entries.find(({ name }) => name === "mcp__docs__deploy")?.description).toMatch(
		/^Needs approval: call it directly, not from a script\./u,
	)
	expect(entries.find(({ name }) => name === "mcp__docs__search")?.description).toBe(
		"Search the docs.",
	)
})
