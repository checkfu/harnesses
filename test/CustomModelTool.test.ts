import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { withCustomModelTool } from "../src/Harness/CustomModelTool.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { ManagedTool } from "../src/Harness/ToolActions.ts"
import { startScriptedMessagesServer } from "./fixtures/ScriptedMessagesServer.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

it("keeps a stored Agent tool in control of its name on recovered managed turns", async () => {
	const declaration = {
		name: "checkfu_generate_text",
		description: "Ask this application's author for prepared text.",
		parameters: { type: "object" },
	} as const
	const request: HarnessTurnRequest = {
		harness: "custom",
		operationId: "turn:1",
		turn: 1,
		provider: "custom",
		modelId: "checkfu/openai/gpt-4o-mini",
		system: null,
		text: "Prepare the text.",
		unpublishedOperationIds: [],
	}
	const recovered = {
		...request,
		operationId: "turn:2",
		turn: 2,
		tools: JSON.stringify([
			{
				type: "custom",
				name: declaration.name,
				description: declaration.description,
				input_schema: declaration.parameters,
			},
		]),
	}
	const outcome = {
		kind: "paused",
		action: {
			tool_use_id: "tu_2_1",
			awaits: "result",
			name: declaration.name,
			mcp_server_name: "",
			input: { prompt: "Prepare the text." },
		},
	} as const
	const host = {
		list: async (input) => (input === recovered ? [declaration] : []),
		call: vi.fn(async () => outcome),
	} satisfies HarnessToolHost
	const actions = { invoke: vi.fn() }
	const tools = withCustomModelTool({
		tools: host,
		actions,
		config: { env: {} },
		selection: { provider: "openai", id: "gpt-4o-mini" },
		session: "sess_00000000000000000000000000000000",
		receipts: { begin: async () => {}, settle: async () => {} },
	})
	const signal = new AbortController().signal
	expect(await tools.list(request, signal)).toEqual([
		expect.objectContaining({ name: declaration.name }),
	])
	expect(await tools.list(recovered, signal)).toEqual([declaration])
	const call = { id: "prepare", name: declaration.name, arguments: outcome.action.input }
	expect(await tools.call(recovered, call, signal)).toEqual(outcome)
	expect(host.call).toHaveBeenCalledExactlyOnceWith(recovered, call, signal)
	expect(actions.invoke).not.toHaveBeenCalled()
})

it.each([
	{ protocol: undefined, modelId: "claude-sonnet-4-5", maxTokens: 1024, maxText: 8192 },
	{ protocol: 2 as const, modelId: "claude-sonnet-4-5", maxTokens: 16_384, maxText: 16_384 },
	{ protocol: 2 as const, modelId: "claude-sonnet-5-5", maxTokens: 32_000, maxText: 16_384 },
	{
		protocol: 2 as const,
		modelId: "claude-opus-4-5",
		effort: "high" as const,
		maxTokens: 32_000,
		maxText: 16_384,
	},
])(
	"sends $maxTokens tokens and returns $maxText characters for $modelId using protocol $protocol",
	async ({ protocol, modelId, effort, maxTokens, maxText }) => {
		const text = "abc".repeat(6000)
		const provider = await startScriptedMessagesServer(() => ({ text }))
		const request: HarnessTurnRequest = {
			harness: "custom",
			operationId: "turn:1",
			turn: 1,
			provider: "custom",
			modelId: `checkfu/anthropic/${modelId}`,
			...(effort === undefined ? {} : { effort }),
			system: null,
			text: "Prepare the text.",
			unpublishedOperationIds: [],
		}
		const receiveResult = async (
			_request: HarnessTurnRequest,
			call: { arguments: unknown },
			target: ManagedTool,
			signal: AbortSignal,
		) => {
			if (target.execute === undefined) {
				throw new Error("Expected a managed tool executor")
			}
			const input = Schema.decodeUnknownSync(Schema.JsonObject)(call.arguments)
			const executed = await target.execute(input, signal, 1)
			const resolved = typeof executed === "function" ? executed() : executed
			if ("kind" in resolved) {
				return resolved
			}
			const { truncated, ...result } = resolved
			return { kind: "result" as const, result, ...(truncated === true ? { truncated } : {}) }
		}
		const begin = vi.fn(async () => {})
		const settle = vi.fn(async () => {})
		try {
			const tools = withCustomModelTool({
				tools: {
					list: async () => [],
					call: async () => {
						throw new Error("Unexpected fallback tool call")
					},
				},
				actions: { invoke: receiveResult },
				config: {
					env: { ANTHROPIC_API_KEY: "fixture" },
					baseUrlOverrides: { anthropic: provider.baseUrl },
				},
				selection: { provider: "anthropic", id: modelId },
				session: "sess_00000000000000000000000000000000",
				receipts: { begin, settle },
				usesV2: (operationId) => operationId === request.operationId && protocol === 2,
			})
			const result = await tools.call(
				request,
				{
					id: "prepare",
					name: "checkfu_generate_text",
					arguments: { prompt: "Prepare the text." },
				},
				new AbortController().signal,
			)
			expect(provider.calls).toHaveLength(1)
			expect(provider.calls.map(({ body }) => JSON.parse(body) as Schema.Json)).toMatchObject([
				{ max_tokens: maxTokens },
			])
			expect(result).toEqual({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: text.slice(0, maxText) }] },
				truncated: true,
			})
			expect(begin).toHaveBeenCalledOnce()
			expect(settle).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					usage_known: true,
					input_tokens: 19,
					output_tokens: 7,
				}),
			)
		} finally {
			await provider.close()
		}
	},
)
