import {
	MAX_TOOL_RESULT_TEXT_LENGTH,
	MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH,
	ToolEvent,
} from "../src/Protocol/SessionFields.ts"
import { Unattended } from "../src/Host/SessionProtocol.ts"
import { MAX_TOOL_CALLS_PER_TURN, MAX_TOOL_INPUT_JSON_LENGTH } from "../src/Protocol/Limits.ts"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"
import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { APPROVAL_AUTHORIZATION_CHANGED } from "../src/Protocol/ToolAuthorization.ts"
import { makeManagedToolHost } from "../src/Harness/ManagedToolHost.ts"
import {
	legacyConnectorDeclarations,
	legacyDescribeTool,
	legacySearchPage,
} from "../src/LegacyDiscovery/index.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import { makeSessionMcp } from "../src/Pi/PiMcpSession.ts"
import type { McpCallOutcome } from "../src/Pi/PiMcpTypes.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

it("keeps saved tool_search rankings and pagination compatible", async () => {
	const catalog = {
		tools: [
			{ name: "mcp__docs__findReport" },
			{ name: "mcp__docs__getReport" },
			{ name: "mcp__docs__searchReport" },
			{ name: "mcp__docs__parse", description: "Search reports." },
			{ name: "mcp__docs__unrelated" },
		],
		connections: [{ name: "docs", status: "listed" as const }],
	}
	const query = "please Ｓearch reports"
	const connections = catalog.connections
	await expect(legacySearchPage(catalog, { query, limit: 2 })).resolves.toEqual({
		names: ["mcp__docs__searchReport", "mcp__docs__findReport"],
		text: JSON.stringify({
			items: [
				{ name: "mcp__docs__searchReport", description: "" },
				{ name: "mcp__docs__findReport", description: "" },
			],
			connections,
			nextOffset: 2,
		}),
	})
	await expect(legacySearchPage(catalog, { query, limit: 2, offset: 2 })).resolves.toEqual({
		names: ["mcp__docs__getReport", "mcp__docs__parse"],
		text: JSON.stringify({
			items: [
				{ name: "mcp__docs__getReport", description: "" },
				{ name: "mcp__docs__parse", description: "Search reports." },
			],
			connections,
			nextOffset: null,
		}),
	})
})

const request: HarnessTurnRequest = {
	harness: "custom",
	operationId: "turn:1",
	turn: 1,
	provider: "custom",
	modelId: "fixture",
	system: null,
	text: "Look up the order.",
	unpublishedOperationIds: [],
}
const call = { id: "provider-call", name: "lookup", arguments: { id: "42" } }
const result = {
	content: [{ type: "text" as const, text: "Order 42 was shipped." }],
	isError: false,
}
const resultTool = { name: "lookup", server: "", awaits: "result" as const }
const isToolEvent = Schema.is(ToolEvent)
const confirmation = { type: "confirmation" as const, allow: true, deny_message: "" }
const signal = () => new AbortController().signal

const fixture = (inlineImages = false) => {
	const data = new Map<string, unknown>()
	const cancelled = new Set<string>()
	const calls = turnCalls()
	const open = (state = data, supportsImages = inlineImages) =>
		makeHarnessToolActions(
			{
				kv: {
					get: <T>(key: string) => state.get(key) as T | undefined,
					put: (key, value) => {
						state.set(key, value)
					},
				},
				transactionSync: (perform) => perform(),
				sync: async () => {},
			},
			(operation) => cancelled.has(operation),
			() => calls,
			() => supportsImages,
		)
	return { open, cancelled, calls, snapshot: () => structuredClone(data) }
}

it.each([
	[
		"confirmation",
		"This tool needs a person's approval and the Session is unattended. Continue without it and explain what you could not do.",
	],
	[
		"result",
		"This tool needs a result from the owner and the Session is unattended. Continue without it and explain what you could not do.",
	],
] as const)("journals an unattended %s refusal before executing a tool", async (awaits, text) => {
	const { open, snapshot, calls } = fixture()
	const execute = vi.fn(async () => result)
	const tool = { ...resultTool, awaits, execute }
	const turn: HarnessTurnRequest = {
		...request,
		unattended: { approvals: "refuse", custom_tools: "refuse" },
	}
	const outcome = {
		kind: "result",
		result: { content: [{ type: "text", text }], isError: true },
	}
	await expect(open().invoke(turn, call, tool, signal())).resolves.toEqual(outcome)
	const reopened = open(snapshot())
	await expect(reopened.invoke(turn, call, tool, signal())).resolves.toEqual(outcome)
	expect(calls.admitted()).toEqual([])
	expect(
		reopened.answerCall(
			"tu_1_1",
			awaits === "confirmation"
				? confirmation
				: {
						type: "result",
						text: "Stale owner answer.",
						is_error: false,
					},
		),
	).toBe("gone")
	expect(execute).not.toHaveBeenCalled()
	expect(reopened.events(turn, undefined, undefined, false)).toEqual([])
	expect(reopened.events(turn)).toMatchObject([
		{ type: "tool_use", tool_use_id: "tu_1_1", name: call.name, input: call.arguments },
		{
			type: "tool_result",
			tool_use_id: "tu_1_1",
			is_error: true,
			rejected: "blocked",
			content: [{ type: "text", text }],
		},
	])
	expect(calls.admitted()).toEqual([])
})

it("keeps the execution budget after a turn full of unattended refusals", async () => {
	const { open, snapshot, calls } = fixture()
	const actions = open()
	const execute = vi.fn(async () => result)
	const turn: HarnessTurnRequest = {
		...request,
		unattended: { approvals: "refuse", custom_tools: "refuse" },
	}
	const input = {
		text: "x".repeat(MAX_TOOL_INPUT_JSON_LENGTH - JSON.stringify({ text: "" }).length),
	}
	for (let index = 0; index < MAX_TOOL_CALLS_PER_TURN; index++) {
		await expect(
			actions.invoke(
				turn,
				{ ...call, id: `refused-${index}`, arguments: input },
				{ ...resultTool, execute },
				signal(),
			),
		).resolves.toMatchObject({ kind: "result", result: { isError: true } })
	}
	const reopened = open(snapshot())
	await expect(
		reopened.invoke(
			turn,
			{ ...call, arguments: input },
			{ ...resultTool, awaits: null, execute },
			signal(),
		),
	).resolves.toEqual({ kind: "result", result })
	expect(execute).toHaveBeenCalledOnce()
	expect(calls.admitted()).toEqual([MAX_TOOL_CALLS_PER_TURN + 1])
	const events = reopened.events(turn)
	expect(events).toHaveLength(MAX_TOOL_CALLS_PER_TURN * 2)
	expect(events.at(-2)).toMatchObject({ type: "tool_use", input })
	expect(events.at(-1)).toMatchObject({
		type: "tool_result",
		is_error: false,
		content: result.content,
	})
	expect(calls.admitted()).toEqual([MAX_TOOL_CALLS_PER_TURN + 1])
})

it("applies built-in workspace permissions to the managed catalog and durable dispatch", async () => {
	const { open } = fixture()
	const executeWorkspace = vi.fn(async () => result)
	const host = (actions: ReturnType<typeof open>) =>
		makeManagedToolHost({
			workspace: ["write", "read", "host_tool"].map((name) => ({
				name,
				description: name,
				parameters: { type: "object" },
				parallel: true,
			})),
			executeWorkspace,
			actions,
			saveFiles: async () => true,
			createMcp: () => {
				throw new Error("The Session has no connectors.")
			},
		})
	const turn = {
		...request,
		builtins: {
			default: { enabled: false },
			tools: { read: { enabled: true, policy: "always_ask" as const } },
		},
	}
	const actions = open()
	const tools = host(actions)
	expect.soft((await tools.list(turn)).map(({ name }) => name)).toEqual(["read", "host_tool"])
	expect.soft((await tools.list(turn)).map(({ parallel }) => parallel)).toEqual([undefined, true])
	expect
		.soft((await tools.listAutomaticallyAllowed(turn)).map(({ name }) => name))
		.toEqual(["host_tool"])
	const disabled = { ...call, name: "write", id: "write-disabled" }
	const read = { ...call, name: "read", id: "read-approval" }
	await expect.soft(tools.call(turn, disabled, signal())).resolves.toMatchObject({
		kind: "result",
		result: { isError: true },
	})
	await expect.soft(tools.call(turn, read, signal(), "private")).resolves.toMatchObject({
		kind: "result",
		result: { isError: true },
	})
	const parked = await tools.call(turn, read, signal())
	expect(executeWorkspace).not.toHaveBeenCalled()
	expect(parked).toMatchObject({
		kind: "paused",
		action: { awaits: "confirmation", name: "read", mcp_server_name: "builtin" },
	})
	if (parked.kind !== "paused") {
		throw new Error("Expected a parked workspace call.")
	}

	const reopened = open()
	expect(reopened.answerCall(parked.action.tool_use_id, confirmation)).toBe("delivered")
	await expect(host(reopened).call(turn, read, signal())).resolves.toEqual({
		kind: "result",
		result,
	})
	await expect(host(open()).call(turn, read, signal())).resolves.toEqual({ kind: "result", result })
	expect(executeWorkspace).toHaveBeenCalledOnce()
	expect(reopened.events(turn)).toMatchObject([
		{ type: "tool_result", tool_use_id: parked.action.tool_use_id, mcp: true, is_error: false },
	])
})

it("recovers saved discovery calls without shadowing a currently declared tool", async () => {
	const make = () => {
		const searchable = vi.fn(async () => new Set(["docs"]))
		const run = vi.fn(async (): Promise<McpCallOutcome> => ({ ok: true, ...result }))
		const actions = fixture().open()
		const host = makeManagedToolHost({
			workspace: [],
			executeWorkspace: async () => result,
			actions,
			saveFiles: async () => true,
			createMcp: () => ({
				publish: () => true,
				discover: async () => {},
				managedTools: () => [
					{
						name: "mcp__docs__lookup",
						publicName: "lookup",
						server: "docs",
						description: "Look up a report.",
						parameters: { type: "object" },
						outputSchema: undefined,
						permission: "ask",
						execute: run,
					},
				],
				mcpErrors: () => [],
				legacyDiscovery: () => true,
				legacySearchableServers: searchable,
			}),
		})
		return { actions, host, run, searchable }
	}
	const turn = { ...request, mcp: { servers: [], networking: null } }
	const saved = {
		id: "saved-search",
		name: "tool_search",
		arguments: { query: "report" },
		legacyDiscovery: "search" as const,
	}
	const { actions, host, run, searchable } = make()
	const recovered = await host.call(turn, saved, signal())
	expect(recovered).toMatchObject({ kind: "result", result: { isError: false } })
	expect(JSON.stringify(recovered)).toContain("mcp__docs__lookup")
	expect(await host.call(turn, saved, signal())).toEqual(recovered)
	expect(searchable).toHaveBeenCalledOnce()
	expect(run).not.toHaveBeenCalled()
	const reported = new Set<string>()
	const confirmed = await actions.confirmLegacyEvents(
		turn,
		reported,
		host.projectLegacyDiscovery,
		signal(),
	)
	expect(JSON.stringify(actions.events(turn, reported, confirmed))).toContain("mcp__docs__lookup")

	searchable.mockResolvedValue(new Set())
	const unavailable = await actions.confirmLegacyEvents(
		turn,
		reported,
		host.projectLegacyDiscovery,
		signal(),
	)
	const events = actions.events(turn, reported, unavailable)
	expect(JSON.stringify(events)).not.toContain("mcp__docs__lookup")
	expect(events).toEqual(
		expect.arrayContaining([expect.objectContaining({ type: "tool_result", is_error: true })]),
	)
	expect(run).not.toHaveBeenCalled()

	const ordinary = make()
	const owned = {
		...turn,
		tools: JSON.stringify([
			{
				type: "custom",
				name: "tool_search",
				description: "An owner-provided search.",
				input_schema: { type: "object", properties: { query: { type: "string" } } },
			},
		]),
	}
	await expect(ordinary.host.call(owned, saved, signal())).resolves.toMatchObject({
		kind: "paused",
		action: { name: "tool_search", awaits: "result" },
	})
	expect(ordinary.searchable).not.toHaveBeenCalled()
	expect(ordinary.run).not.toHaveBeenCalled()
})

it("recognizes a saved schema lookup only when its declaration is unambiguous", () => {
	expect(legacyConnectorDeclarations([legacyDescribeTool]).get(legacyDescribeTool.name)).toBe(
		"describe",
	)
	const different = { ...legacyDescribeTool, parameters: { type: "object" } }
	expect(legacyConnectorDeclarations([different]).size).toBe(0)
	expect(
		legacyConnectorDeclarations([legacyDescribeTool, different]).get(legacyDescribeTool.name),
	).toBe("ambiguous")
})

const caption = { type: "text", text: "See chart." } as const
const imageBytes = new Uint8Array([137, 80, 78, 71])
const image = { type: "image", mimeType: "image/png", data: "iVBORw==" } as const
const structured = { title: "Sales by month" }
const largeStructure = { title: "a".repeat(5000) }
const reportOutputSchema = { type: "object", properties: { title: { type: "string" } } }
const imageNote = (index: number) =>
	`Tool result image: /workspace/.checkfu/tool-results/1/1/${index}.png`
const structuredNote = "Structured tool result:"
const structurePath = "/workspace/.checkfu/tool-results/1/1/structured.json"

const placeholder = "[image/png image]"
const json = JSON.stringify(structured)

it.each([
	{
		name: "text",
		blocks: [caption],
		isError: false,
		model: [caption.text],
		published: [caption.text],
	},
	{
		name: "text and image",
		blocks: [caption, image],
		isError: false,
		model: [imageNote(2), caption.text],
		published: [caption.text, placeholder],
		files: [{ name: "2.png", content: imageBytes }],
	},
	{
		name: "image then error text",
		blocks: [image, caption],
		isError: true,
		model: [imageNote(1), caption.text],
		published: [placeholder, caption.text],
		files: [{ name: "1.png", content: imageBytes }],
	},
	{
		name: "image",
		blocks: [image],
		isError: false,
		model: [imageNote(1)],
		published: [placeholder],
		files: [{ name: "1.png", content: imageBytes }],
	},
	{
		name: "image and structured output",
		blocks: [image],
		isError: false,
		structured,
		model: [imageNote(1), json],
		published: [json, placeholder],
		files: [{ name: "1.png", content: imageBytes }],
	},
	{
		name: "structured output",
		blocks: [],
		isError: false,
		structured,
		model: [json],
		published: [json],
	},
	{
		name: "private structured script output",
		blocks: [caption],
		isError: false,
		structured,
		privateCall: true,
		model: [`${structuredNote} ${json}`, caption.text],
		published: [caption.text],
	},
	{
		name: "private structured error",
		blocks: [caption],
		isError: true,
		structured,
		privateCall: true,
		model: [`${structuredNote} ${json}`, caption.text],
		published: [caption.text],
	},
	{
		name: "private structured spill failure",
		blocks: [caption],
		isError: true,
		structured: largeStructure,
		privateCall: true,
		model: ["The tool result files could not be saved in the workspace.", caption.text],
		published: [caption.text],
		files: [{ name: "structured.json", content: JSON.stringify(largeStructure) }],
		saveFailed: true,
		truncated: true,
	},
	{
		name: "caption and structured output",
		blocks: [caption],
		isError: false,
		structured,
		model: [`${structuredNote} ${json}`, caption.text],
		published: [caption.text],
	},
	{
		name: "caption and large structured output",
		blocks: [caption],
		isError: false,
		structured: largeStructure,
		model: [`${structuredNote} ${structurePath}`, caption.text],
		published: [caption.text],
		files: [{ name: "structured.json", content: JSON.stringify(largeStructure) }],
	},
	{
		name: "invalid image",
		blocks: [{ ...image, data: "%" }],
		isError: false,
		model: ["[1 tool result images exceeded the supported limits.]"],
		published: [placeholder],
		truncated: true,
	},
] as const)(
	"captures $name through the managed MCP host and replays the same result",
	async (scenario) => {
		const { open, snapshot } = fixture()
		const nativeCall = { ...call, name: "mcp__reports__lookup" }
		const turn = {
			...request,
			mcp: {
				servers: [
					{
						name: "reports",
						url: "https://reports.example.test/mcp",
						credential_id: null,
						vault_id: null,
					},
				],
				networking: null,
			},
		}
		const execute = vi.fn(async (): Promise<McpCallOutcome> => ({
			ok: true,
			content: scenario.blocks,
			isError: scenario.isError && !("saveFailed" in scenario),
			...("structured" in scenario ? { structuredContent: scenario.structured } : {}),
		}))
		const saveFiles = vi.fn(async () => !("saveFailed" in scenario))
		const host = (actions: ReturnType<typeof open>) =>
			makeManagedToolHost({
				workspace: [],
				executeWorkspace: async () => {
					throw new Error("Expected a managed tool.")
				},
				actions,
				saveFiles,
				createMcp: () => ({
					publish: () => true,
					discover: async () => {},
					mcpErrors: () => [],
					undiscovered: () => false,
					toolOf: () => undefined,
					extensions: () => [],
					managedTools: () => [
						{
							name: nativeCall.name,
							publicName: "lookup",
							server: "reports",
							description: "Look up the report.",
							parameters: { type: "object", properties: { id: { type: "string" } } },
							outputSchema: "privateCall" in scenario ? reportOutputSchema : undefined,
							permission: "allow",
							title: "Look up report",
							annotations: { read_only: true, idempotent: false },
							execute,
						},
					],
				}),
			})
		const visibility = "privateCall" in scenario ? "private" : undefined
		const expected = {
			kind: "result",
			result: {
				content: scenario.model.map((text) => ({ type: "text", text })),
				isError: scenario.isError,
				...("privateCall" in scenario ? { structuredOutput: scenario.structured } : {}),
			},
			...("truncated" in scenario ? { truncated: true } : {}),
		}
		await expect(host(open()).call(turn, nativeCall, signal(), visibility)).resolves.toEqual(
			expected,
		)
		const stored = snapshot()
		expect(JSON.stringify([...stored.values()])).not.toContain(image.data)
		const reopened = open(stored)
		await expect(host(reopened).call(turn, nativeCall, signal(), visibility)).resolves.toEqual(
			expected,
		)
		expect(execute).toHaveBeenCalledExactlyOnceWith(call.arguments, expect.any(AbortSignal))
		if ("files" in scenario) {
			expect(saveFiles).toHaveBeenCalledExactlyOnceWith(
				turn,
				scenario.files,
				1,
				expect.any(AbortSignal),
			)
		} else {
			expect(saveFiles).not.toHaveBeenCalled()
		}
		if (visibility === "private") {
			expect(reopened.events(turn)).toEqual([])
			return
		}
		expect(reopened.events(turn)).toMatchObject([
			{
				type: "tool_use",
				tool_use_id: "tu_1_1",
				evaluated_permission: "allow",
				tool_title: "Look up report",
				tool_annotations: { read_only: true, idempotent: false },
			},
			{
				type: "tool_result",
				tool_use_id: "tu_1_1",
				mcp: true,
				content: scenario.published.map((text) => ({ type: "text", text })),
				is_error: scenario.isError,
			},
		])
		expect(reopened.events(turn)[1]?.truncated).toBe(
			scenario.blocks.some((block) => block.type === "image") ? true : undefined,
		)
	},
)

it("publishes the server's whole answer while the model keeps its own cap", async () => {
	const { open } = fixture()
	const answer = JSON.stringify({ rows: "r".repeat(20_000) })
	const nativeCall = { ...call, name: "mcp__reports__lookup" }
	const turn = {
		...request,
		mcp: {
			servers: [
				{
					name: "reports",
					url: "https://reports.example.test/mcp",
					credential_id: null,
					vault_id: null,
				},
			],
			networking: null,
		},
	}
	const saveFiles = vi.fn(async () => true)
	const host = makeManagedToolHost({
		workspace: [],
		executeWorkspace: async () => {
			throw new Error("Expected a managed tool.")
		},
		actions: open(),
		saveFiles,
		createMcp: () => ({
			publish: () => true,
			discover: async () => {},
			mcpErrors: () => [],
			managedTools: () => [
				{
					name: nativeCall.name,
					publicName: "lookup",
					server: "reports",
					description: "Look up the report.",
					parameters: { type: "object" },
					outputSchema: undefined,
					permission: "allow",
					execute: async () => ({
						ok: true,
						content: [{ type: "text", text: answer }],
						isError: false,
					}),
				},
			],
		}),
	})
	const path = "/workspace/.checkfu/tool-results/1/1/content.json"
	expect(await host.call(turn, nativeCall, signal())).toEqual({
		kind: "result",
		result: {
			content: [
				{ type: "text", text: `Full tool result (${answer.length} bytes): ${path}` },
				{ type: "text", text: answer.slice(0, MAX_TOOL_RESULT_TEXT_LENGTH) },
			],
			isError: false,
		},
		truncated: true,
	})
	expect(saveFiles).toHaveBeenCalledExactlyOnceWith(
		turn,
		[{ name: "content.json", content: answer }],
		1,
		expect.any(AbortSignal),
	)
	const [, published] = open().events(turn)
	expect(published).toEqual({
		type: "tool_result",
		tool_use_id: "tu_1_1",
		mcp: true,
		content: [{ type: "text", text: answer }],
		is_error: false,
	})
})

it("replays inline images between their original captions", async () => {
	const { open, snapshot } = fixture(true)
	const selected = { ...request, harness: "claude-code" as const }
	const content = [caption, image, { type: "text" as const, text: "After chart." }]
	const execute = vi.fn(async () => ({ content, isError: false }))
	const tool = { name: "lookup", server: "reports", awaits: null, execute }

	await expect(open().invoke(selected, call, tool, signal())).resolves.toEqual({
		kind: "result",
		result: { content, isError: false },
	})
	expect(open(snapshot()).stepToolImages(selected, [call.id]).get(call.id)).toEqual({
		content,
		truncated: false,
	})
	expect(execute).toHaveBeenCalledOnce()
})

it("retains an admitted image for private replay without adding it to public tool events", async () => {
	const { open, snapshot } = fixture(true)
	const first = open()
	const selected = { ...request, harness: "codex" }
	const oversized = { ...image, data: "A".repeat(128 * 1024) }
	const execute = vi.fn(async () => ({ content: [caption, image, oversized], isError: false }))
	const tool = { name: "lookup", server: "reports", awaits: null, execute }
	expect(await first.invoke(selected, call, tool, signal())).toEqual({
		kind: "result",
		result: { content: [caption, image], isError: false },
		truncated: true,
	})
	const reopened = open(snapshot())
	expect(reopened.stepToolImages(selected, [call.id]).get(call.id)).toEqual({
		content: [caption, image],
		truncated: false,
	})
	expect(
		reopened.stepToolImages({ ...selected, turn: 2, operationId: "turn:2" }, [call.id]).size,
	).toBe(0)
	expect(reopened.events(selected)).toMatchObject([
		{ type: "tool_use", tool_use_id: "tu_1_1" },
		{ type: "tool_result", tool_use_id: "tu_1_1", truncated: true, content: [caption] },
	])
	expect(JSON.stringify(reopened.events(selected))).not.toContain(image.data)
	expect(execute).toHaveBeenCalledTimes(1)
})

it("uses the durable owner image budget after recovery and gives owner images priority over later results", async () => {
	const { open, snapshot } = fixture()
	const selected = { ...request, harness: "codex" }
	const old = open()
	const parked = await old.invoke(selected, call, resultTool, signal())
	if (parked.kind !== "paused") {
		throw new Error("Expected the old runtime to park the tool.")
	}
	const state = snapshot()
	const current = open(state, true)
	const ownerImage = { ...image, data: "A".repeat(80_000) }
	const maximum = current.ownerToolImageRoom(selected)
	const answer = {
		type: "result" as const,
		text: "This is the owner's image.",
		is_error: true,
		images: [{ data: ownerImage.data, media_type: "image/png" as const }],
	}
	expect(current.answerCall(parked.action.tool_use_id, answer)).toBe("delivered")
	expect(current.answerCall(parked.action.tool_use_id, answer)).toBe("delivered")
	const restarted = open(state, true)
	expect(restarted.ownerToolImageRoom(selected)).toBe(maximum - 80_128)
	await restarted.invoke(selected, call, resultTool, signal())
	const connector = { ...call, id: "connector-call" }
	await restarted.invoke(
		selected,
		connector,
		{
			name: "lookup",
			server: "reports",
			awaits: null,
			execute: async () => ({
				content: [caption, { ...image, data: "B".repeat(80_000) }],
				isError: false,
			}),
		},
		signal(),
	)
	const projected = restarted.stepToolImages(selected, [call.id, connector.id])
	expect(projected.get(call.id)).toEqual({
		content: [{ type: "text", text: answer.text }, ownerImage],
		truncated: false,
	})
	expect(projected.get(connector.id)).toEqual({ content: [caption], truncated: true })
})

it("reopens a resumable script on the same durable call and cannot reinterpret it as an ordinary tool", async () => {
	const { open, snapshot } = fixture()
	const began = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const scriptCall = { ...call, name: "codemode", arguments: { code: "return 42" } }
	const script = { name: scriptCall.name, server: "", awaits: null, resumable: true as const }
	const original = open().invoke(
		request,
		scriptCall,
		{
			...script,
			execute: async () => {
				began.resolve()
				await release.promise
				return result
			},
		},
		signal(),
	)
	try {
		await began.promise
		const restored = open(snapshot())
		expect(restored.ownsResumableCall(request, 1)).toBe(true)
		expect(restored.ownsResumableCall({ ...request, operationId: "turn:2" }, 1)).toBe(false)
		const execute = vi.fn(async () => result)
		await expect(
			restored.invoke(
				request,
				scriptCall,
				{
					name: scriptCall.name,
					server: "",
					awaits: null,
					execute,
				},
				signal(),
			),
		).resolves.toMatchObject({ kind: "result", result: { isError: true } })
		expect(execute).not.toHaveBeenCalled()
		await expect(
			restored.invoke(request, scriptCall, { ...script, execute }, signal()),
		).resolves.toMatchObject({
			kind: "result",
			result,
		})
		expect(execute).toHaveBeenCalledExactlyOnceWith(
			scriptCall.arguments,
			expect.any(AbortSignal),
			1,
		)
		expect(restored.ownsResumableCall(request, 1)).toBe(false)
	} finally {
		release.resolve()
		await original
	}
})

it("keeps a script’s tool results private and isolates their call IDs from model calls", async () => {
	const { open, snapshot } = fixture()
	const first = open()
	const privateOutput = {
		content: [{ type: "text" as const, text: "Internal step." }],
		isError: false,
	}
	const executePrivate = vi.fn(async () => privateOutput)
	const tool = { name: "lookup", server: "reports", awaits: null }
	const privateTool = { ...tool, execute: executePrivate }
	await expect(first.invoke(request, call, privateTool, signal(), "private")).resolves.toEqual({
		kind: "result",
		result: privateOutput,
	})
	const reopened = open(snapshot())
	expect(reopened.events(request)).toEqual([])
	expect(reopened.stepToolImages(request, [call.id]).size).toBe(0)
	await expect(reopened.invoke(request, call, privateTool, signal(), "private")).resolves.toEqual({
		kind: "result",
		result: privateOutput,
	})
	expect(executePrivate).toHaveBeenCalledTimes(1)
	await expect(
		reopened.invoke(request, call, { ...tool, execute: async () => result }, signal()),
	).resolves.toEqual({ kind: "result", result })
	expect(reopened.events(request)).toMatchObject([
		{ type: "tool_use", tool_use_id: "tu_1_2" },
		{ type: "tool_result", tool_use_id: "tu_1_2", content: result.content },
	])
})

it("records a tool without an MCP server under its own name", async () => {
	const { open } = fixture()
	const search = { id: "search-call", name: "codemode", arguments: { code: "return 1" } }
	const tool = { name: "codemode", server: "", awaits: null, execute: async () => result }
	await open().invoke(request, search, tool, signal())
	const events = open().events(request)
	expect(events).toEqual([
		{
			type: "tool_use",
			tool_use_id: "tu_1_1",
			name: "codemode",
			tool_kind: "checkfu",
			input: search.arguments,
		},
		{ type: "tool_result", tool_use_id: "tu_1_1", content: result.content, is_error: false },
	])
	expect(events.every(isToolEvent)).toBe(true)
})

it("parks for a customer result and keeps the first answer through a reopen", async () => {
	const { open } = fixture()
	const answer = { type: "result" as const, text: "Order 42 was shipped.", is_error: false }
	await expect(open().invoke(request, call, resultTool, signal())).resolves.toEqual({
		kind: "paused",
		action: {
			tool_use_id: "tu_1_1",
			awaits: "result",
			name: "lookup",
			mcp_server_name: "",
			input: { id: "42" },
		},
	})
	const reopened = open()
	expect(reopened.answerCall("tu_1_1", confirmation)).toBe("gone")
	expect(reopened.answerCall("tu_1_1", answer)).toBe("delivered")
	expect(open().answerCall("tu_1_1", answer)).toBe("delivered")
	expect(reopened.answerCall("tu_1_1", { ...answer, text: "Replacement" })).toBe("gone")
	expect(reopened.ready("tu_1_1")).toBe(true)
	await expect(open().invoke(request, call, resultTool, signal())).resolves.toEqual({
		kind: "result",
		result,
	})
	await expect(
		open().invoke(request, { ...call, arguments: { id: "99" } }, resultTool, signal()),
	).resolves.toMatchObject({ kind: "result", result: { isError: true } })
	expect(reopened.events(request)).toEqual([])
})

it("runs an approved tool once and returns the same captured result after a reopen", async () => {
	const { open } = fixture()
	const execute = vi.fn(async () => result)
	const tool = {
		name: "lookup",
		server: "orders",
		awaits: "confirmation" as const,
		title: "Look up order",
		annotations: { destructive: false },
		execute,
	}
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "paused",
		action: {
			tool_use_id: "tu_1_1",
			awaits: "confirmation",
			mcp_server_name: "orders",
			tool_title: "Look up order",
			tool_annotations: { destructive: false },
		},
	})
	expect(execute).not.toHaveBeenCalled()
	expect(open().answerCall("tu_1_1", confirmation)).toBe("delivered")
	expect(open().answerCall("tu_1_1", confirmation)).toBe("delivered")
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "result",
		result,
	})
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "result",
		result,
	})
	expect(execute).toHaveBeenCalledTimes(1)
	expect(execute).toHaveBeenCalledWith(call.arguments, expect.any(AbortSignal), 1)
	expect(open().events(request)).toMatchObject([
		{ type: "tool_result", tool_use_id: "tu_1_1", mcp: true, is_error: false },
	])
})

it("refuses a retained bound approval recorded without an authorization identity", async () => {
	const { open, snapshot } = fixture()
	const execute = vi.fn(async () => result)
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "paused",
	})
	const reopened = open(snapshot())
	expect(reopened.answerCall("tu_1_1", confirmation)).toBe("delivered")
	await expect(
		reopened.invoke(
			request,
			call,
			{
				...tool,
				authorization: {
					vaultId: "vault",
					credentialId: "credential",
					url: "https://orders.example/mcp",
					generation: "held",
				},
			},
			signal(),
		),
	).resolves.toMatchObject({
		kind: "result",
		result: { isError: true, content: [{ type: "text", text: APPROVAL_AUTHORIZATION_CHANGED }] },
	})
	expect(execute).not.toHaveBeenCalled()
})

it("returns a denial and discards answers to interrupted calls", async () => {
	const { open, cancelled } = fixture()
	const execute = vi.fn(async () => result)
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	const actions = open()
	await actions.invoke(request, call, tool, signal())
	expect(
		actions.answerCall("tu_1_1", { ...confirmation, allow: false, deny_message: "Restricted." }),
	).toBe("delivered")
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "result",
		result: {
			isError: true,
			content: [{ type: "text", text: "The user denied this call: Restricted." }],
		},
	})
	expect(execute).not.toHaveBeenCalled()
	expect(open().events(request)).toEqual([
		{
			type: "tool_result",
			tool_use_id: "tu_1_1",
			mcp: true,
			is_error: true,
			rejected: "blocked",
			content: [{ type: "text", text: "The user denied this call: Restricted." }],
		},
	])
	await actions.invoke(request, { ...call, id: "another" }, tool, signal())
	cancelled.add(request.operationId)
	expect(open().answerCall("tu_1_2", confirmation)).toBe("gone")
	expect(execute).not.toHaveBeenCalled()
})

it("refuses to resend an approved remote call whose outcome is unknown", async () => {
	const { open, cancelled, snapshot } = fixture()
	const invoked = Promise.withResolvers<void>()
	const held = Promise.withResolvers<typeof result>()
	const execute = vi.fn(() => {
		invoked.resolve()
		return held.promise
	})
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	const old = open()
	await old.invoke(request, call, tool, signal())
	await expect(old.recoverInterrupted(request, call, signal())).resolves.toBeUndefined()
	expect(old.answerCall("tu_1_1", confirmation)).toBe("delivered")
	void old.invoke(request, call, tool, signal())
	await invoked.promise
	await expect(old.recoverInterrupted(request, call, signal())).resolves.toBeUndefined()
	const reopened = open()
	const before = snapshot()
	for (const different of [
		{ ...call, id: "unstarted" },
		{ ...call, name: "other" },
		{ ...call, arguments: { id: "43" } },
	]) {
		await expect(reopened.recoverInterrupted(request, different, signal())).resolves.toBeUndefined()
	}
	cancelled.add(request.operationId)
	await expect(reopened.recoverInterrupted(request, call, signal())).resolves.toBeUndefined()
	cancelled.delete(request.operationId)
	expect(snapshot()).toEqual(before)
	const unknown = await reopened.recoverInterrupted(request, call, signal())
	expect(unknown).toMatchObject({
		kind: "result",
		result: { isError: true, unconfirmed: true },
	})
	expect(open().events(request)).toEqual([
		{
			type: "tool_result",
			tool_use_id: "tu_1_1",
			mcp: true,
			is_error: true,
			unconfirmed: true,
			content: [
				{
					type: "text",
					text: expect.stringContaining("Check the provider before retrying."),
				},
			],
		},
	])
	await expect(open().recoverInterrupted(request, call, signal())).resolves.toEqual(unknown)
	await expect(open().invoke(request, call, tool, signal())).resolves.toEqual(unknown)
	expect(execute).toHaveBeenCalledTimes(1)
})

it("joins concurrent retries of the same live approved tool execution", async () => {
	const { open } = fixture()
	const invoked = Promise.withResolvers<void>()
	const held = Promise.withResolvers<typeof result>()
	const execute = vi.fn(() => {
		invoked.resolve()
		return held.promise
	})
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	const actions = open()
	await actions.invoke(request, call, tool, signal())
	expect(actions.answerCall("tu_1_1", confirmation)).toBe("delivered")
	const first = actions.invoke(request, call, tool, signal())
	await invoked.promise
	const retry = actions.invoke(request, call, tool, signal())
	held.resolve(result)
	await expect(first).resolves.toMatchObject({ kind: "result", result })
	await expect(retry).resolves.toMatchObject({ kind: "result", result })
	expect(execute).toHaveBeenCalledTimes(1)
})

it("reopens a completed workspace receipt and bounds its public input and result", async () => {
	const { open } = fixture()
	const write = { id: "write-call", name: "write", arguments: { content: "x".repeat(19_000) } }
	const large = { content: [{ type: "text" as const, text: "y".repeat(20_000) }], isError: false }
	const execute = vi.fn(async () => large)
	const tool = { name: "write", workspace: true as const, server: "", awaits: null, execute }
	const first = await open().invoke(request, write, tool, signal())
	expect(first).toEqual({ kind: "result", result: large })
	expect(await open().invoke(request, write, tool, signal())).toEqual(first)
	expect(execute).toHaveBeenCalledExactlyOnceWith(write.arguments, expect.any(AbortSignal), 1)
	expect(
		await open().invoke(
			request,
			{ ...write, arguments: { content: "z".repeat(19_000) } },
			tool,
			signal(),
		),
	).toMatchObject({
		kind: "result",
		result: { isError: true },
	})
	expect(open().events(request)).toEqual([
		{
			type: "tool_use",
			tool_use_id: "tu_1_1",
			name: "write",
			tool_kind: "write",
			input: {},
			truncated: true,
		},
		{ type: "tool_result", tool_use_id: "tu_1_1", content: large.content, is_error: false },
	])
})

it("restores a previously reserved workspace result once under its original ID", () => {
	const { open, calls } = fixture()
	const state = new Map<string, unknown>([
		[`harness-tool:${JSON.stringify([request.operationId, call.id])}`, 1],
	])
	expect(calls.admit(1)).toBe(true)
	const actions = open(state)
	actions.restoreWorkspace(request, 2, call, result, true)
	expect(actions.events(request)).toEqual([])
	actions.restoreWorkspace(request, 1, call, result, true)
	open(state).restoreWorkspace(request, 1, call, { ...result, isError: true })
	expect(open(state).events(request)).toEqual([
		{
			type: "tool_use",
			tool_use_id: "tu_1_1",
			name: "lookup",
			tool_kind: "other",
			input: call.arguments,
		},
		{
			type: "tool_result",
			tool_use_id: "tu_1_1",
			content: result.content,
			is_error: false,
			truncated: true,
		},
	])
})

it("will not repeat a workspace effect whose result was lost", async () => {
	const { open, snapshot } = fixture()
	const started = Promise.withResolvers<void>()
	const completed = Promise.withResolvers<typeof result>()
	const execute = vi.fn(() => {
		started.resolve()
		return completed.promise
	})
	const tool = { name: call.name, workspace: true as const, server: "", awaits: null, execute }
	const former = open().invoke(request, call, tool, signal())
	try {
		await started.promise
		const reopened = open(snapshot())
		expect(reopened.events(request)).toEqual([])
		const outcome = await reopened.invoke(request, call, tool, signal())
		expect(outcome).toMatchObject({
			kind: "result",
			result: {
				isError: true,
				content: [{ type: "text", text: expect.stringContaining("unavailable") }],
			},
		})
		expect(await reopened.invoke(request, call, tool, signal())).toEqual(outcome)
		expect(execute).toHaveBeenCalledTimes(1)
		expect(reopened.events(request)).toMatchObject([
			{ type: "tool_use", tool_use_id: "tu_1_1" },
			{ type: "tool_result", tool_use_id: "tu_1_1", is_error: true },
		])
	} finally {
		completed.resolve(result)
		await former
	}
})

it.each(["confirmation", "result"] as const)(
	"retains full arguments when a tool awaits %s",
	async (awaits) => {
		const { open } = fixture()
		const args = { document: "a".repeat(20_000) }
		const invoke = { ...call, arguments: args }
		const tool = { name: call.name, server: "orders", awaits }
		const expected = { kind: "paused", action: { tool_use_id: "tu_1_1", input: args } }
		expect(await open().invoke(request, invoke, tool, signal())).toMatchObject(expected)
		expect(await open().invoke(request, invoke, tool, signal())).toMatchObject(expected)
	},
)

it("keeps published workspace results within the turn budget when an older action settles", async () => {
	const { open, snapshot } = fixture()
	const actions = open()
	const reads = 32
	const block = {
		content: [
			{ type: "text" as const, text: "x".repeat(MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH / reads) },
		],
		isError: false,
	}
	const approved = {
		name: "lookup",
		server: "orders",
		awaits: "confirmation" as const,
		execute: async () => block,
	}
	const workspace = {
		name: "read",
		server: "",
		workspace: true as const,
		awaits: null,
		execute: async () => block,
	}
	expect(await actions.invoke(request, call, approved, signal())).toMatchObject({ kind: "paused" })
	for (let index = 0; index < reads; index += 1) {
		await actions.invoke(
			request,
			{ id: `read-${index}`, name: "read", arguments: {} },
			workspace,
			signal(),
		)
	}
	const published = actions.events(request)
	expect(published).toHaveLength(reads * 2)
	const reported = new Set(published.map(({ tool_use_id }) => tool_use_id))
	const resumed = open(snapshot())
	expect(resumed.answerCall("tu_1_1", confirmation)).toBe("delivered")
	await resumed.invoke(request, call, approved, signal())
	expect(resumed.events(request, reported)).toEqual([
		...published,
		{
			type: "tool_result",
			tool_use_id: "tu_1_1",
			mcp: true,
			is_error: false,
			content: [],
			truncated: true,
		},
	])
})

it("keeps a rejected workspace RPC ambiguous across reopen", async () => {
	const { open, snapshot } = fixture()
	const execute = vi.fn(async () => {
		throw new Error("The response was lost after the write.")
	})
	const tool = { name: "write", server: "", workspace: true as const, awaits: null, execute }
	const write = { ...call, name: "write" }
	const outcome = await open().invoke(request, write, tool, signal())
	expect(outcome).toMatchObject({
		kind: "result",
		result: {
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("unavailable") }],
		},
	})
	expect(await open(snapshot()).invoke(request, write, tool, signal())).toEqual(outcome)
	expect(execute).toHaveBeenCalledOnce()
})

it("refuses a corrupt retained result without invoking the workspace again", async () => {
	const { open, snapshot } = fixture()
	const execute = vi.fn(async () => result)
	const tool = { name: call.name, server: "", awaits: null, workspace: true as const, execute }
	await open().invoke(request, call, tool, signal())
	const broken = snapshot()
	broken.set("harness-action:tu_1_1", { state: "finished", operation: request.operationId })
	const reopened = open(broken)
	await expect(reopened.invoke(request, call, tool, signal())).rejects.toThrow(
		"Invalid durable harness record",
	)
	expect(execute).toHaveBeenCalledOnce()
})

it("does not reuse a completed workspace task after a counter rewind", async () => {
	const { open, snapshot } = fixture()
	const execute = vi.fn(async () => result)
	const tool = { name: call.name, server: "", awaits: null, workspace: true as const, execute }
	await open().invoke(request, call, tool, signal())
	const before = snapshot()
	const corrupted = structuredClone(before)
	corrupted.delete(`harness-next-task:${request.operationId}`)
	const reopened = open(corrupted)
	await expect(
		reopened.invoke(request, { ...call, id: "another-call" }, tool, signal()),
	).rejects.toThrow("reuse a task slot")
	expect(execute).toHaveBeenCalledOnce()
	expect(corrupted.get("harness-action:tu_1_1")).toEqual(before.get("harness-action:tu_1_1"))
})

it.each([
	{ kind: "MCP", tool: { name: "lookup", server: "orders", awaits: "confirmation" as const } },
	{
		kind: "built-in",
		tool: { name: "write", server: "", workspace: true as const, awaits: null },
	},
])("parks or refuses an approval for a $kind tool in an unattended Session", async ({ tool }) => {
	const turn = {
		...request,
		builtins: { default: { enabled: true, policy: "always_ask" as const } },
	}
	const execute = vi.fn(async () => result)
	const target = { ...tool, execute }
	const toolCall = { ...call, name: tool.name }
	await expect(
		fixture()
			.open()
			.invoke(
				{ ...turn, unattended: { custom_tools: "refuse", approvals: "wait" } },
				toolCall,
				target,
				signal(),
			),
	).resolves.toMatchObject({ kind: "paused", action: { awaits: "confirmation", name: tool.name } })
	for (const attendance of [
		{ custom_tools: "wait", approvals: "refuse" },
		{ custom_tools: "wait" },
	]) {
		const unattended = Schema.decodeUnknownSync(Unattended)(attendance)
		await expect(
			fixture()
				.open()
				.invoke({ ...turn, unattended }, toolCall, target, signal()),
		).resolves.toMatchObject({
			kind: "result",
			result: {
				isError: true,
				content: [
					{
						text: "This tool needs a person's approval and the Session is unattended. Continue without it and explain what you could not do.",
					},
				],
			},
		})
	}
	expect(execute).not.toHaveBeenCalled()
})

it.each([
	{ tool: "lookup", annotations: { readOnlyHint: true }, paused: false },
	{ tool: "deploy", annotations: { readOnlyHint: false }, paused: true },
	{ tool: "publish", annotations: undefined, paused: true },
])(
	"runs $tool under allow_read_only only when it is marked read-only",
	async ({ tool, annotations, paused }) => {
		const { open } = fixture()
		const kept = new Map<string, string>()
		const executed: Array<string> = []
		const agentTools = [
			{
				type: "mcp_toolset" as const,
				mcp_server_name: "docs",
				default_config: { permission_policy: { type: "allow_read_only" as const } },
			},
		]
		const mcp = makeSessionMcp({
			kv: { get: (key) => kept.get(key), put: (key, value) => kept.set(key, value) },
			now: () => 0,
			admittedTurn: () => 1,
			agentTools: () => agentTools,
			vaults: {
				authorization: async () => "fixture-authorization",
				api: async () => ({ ok: false, message: "unexpected API call" }),
				list: async () => ({
					ok: true,
					tools: [
						{
							name: tool,
							description: "Test tool",
							inputSchema: { type: "object" },
							...(annotations === undefined ? {} : { annotations }),
						},
					],
				}),
				call: async (_vault, _credential, _url, called) => {
					executed.push(called.name)
					return { ok: true, content: [{ type: "text", text: called.name }], isError: false }
				},
			},
		})
		const actions = open()
		const host = makeManagedToolHost({
			workspace: [],
			executeWorkspace: async () => {
				throw new Error("Expected a managed tool.")
			},
			actions,
			saveFiles: async () => true,
			createMcp: () => mcp,
		})
		const turn: HarnessTurnRequest = {
			...request,
			tools: JSON.stringify(agentTools),
			mcp: {
				networking: null,
				servers: [
					{
						name: "docs",
						url: "https://example.test/mcp",
						vault_id: "vlt_1",
						credential_id: "cred_1",
					},
				],
			},
		}
		const outcome = await host.call(
			turn,
			{ id: "provider-call", name: `mcp__docs__${tool}`, arguments: {} },
			signal(),
		)
		if (paused) {
			expect(outcome).toMatchObject({
				kind: "paused",
				action: {
					awaits: "confirmation",
					name: tool,
					mcp_server_name: "docs",
					permission_source: "annotation",
				},
			})
			expect(executed).toEqual([])
			return
		}
		expect(outcome).toMatchObject({ kind: "result", result: { isError: false } })
		expect(executed).toEqual([tool])
		expect(actions.events(turn)).toMatchObject([
			{
				type: "tool_use",
				name: tool,
				tool_annotations: { read_only: true },
				permission_source: "annotation",
				evaluated_permission: "allow",
			},
			{ type: "tool_result", is_error: false },
		])
	},
)
