import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import { getCurrentTools } from "@earendil-works/pi-ai"
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it, vi } from "vitest"
import { makeAlternateSession } from "../src/Harness/AlternateSession.ts"
import { makeAlternateTurns } from "../src/Harness/AlternateTurns.ts"
import { makeHarnessUsageReceipts } from "../src/Harness/HarnessUsageReceipts.ts"
import { makeManagedToolHost } from "../src/Harness/ManagedToolHost.ts"
import { failedHarnessTurn } from "../src/Harness/HarnessTurn.ts"
import { MODEL_SPEND_REFUSAL_MESSAGE } from "../src/Harness/ProviderModelUsage.ts"
import {
	SUBAGENT_RECEIPT_PREFIX,
	makeKeyedProviderUsageReceipts,
} from "../src/Harness/ProviderUsageReceipts.ts"
import { openSteppedHarness } from "../src/Harness/SteppedHarness.ts"
import { SUBAGENT_NOTE, SUBAGENT_TOOL_NAME, rosterSection } from "../src/Harness/SubagentPrompt.ts"
import {
	clearSubagentOperationState,
	makeSubagentUsageTracker,
	withHarnessSubagents,
} from "../src/Harness/SubagentRunner.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { ModelSpendRefused } from "../src/Pi/ModelUsageCalls.ts"
import type {
	BeginUsageInput,
	ModelUsageRecorder,
	SettleUsageInput,
} from "../src/Pi/ModelUsageCalls.ts"
import { BUILTIN_TOOL_SERVER } from "../src/Protocol/BuiltinTools.ts"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"
import type { WorkspaceTool, WorkspaceToolCall } from "../src/Workspace/Tools.ts"
import {
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

const SESSION_ID = "sess_00000000000000000000000000000001"

const baseRequest: HarnessTurnRequest = {
	harness: "claude-code",
	operationId: "turn:1",
	turn: 1,
	provider: "openai",
	modelId: "gpt-4o-mini",
	system: "You coordinate.",
	text: "Delegate the work.",
	unpublishedOperationIds: [],
}

const toolCalls = (
	model: Model<Api>,
	calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: object }>,
	inputTokens = 1,
	outputTokens = 1,
): AssistantMessage => ({
	...makeAssistantReply(model, null, "", inputTokens, outputTokens),
	content: calls.map((call) => ({
		type: "toolCall" as const,
		...call,
		arguments: { ...call.arguments },
	})),
	stopReason: "toolUse",
})

const resultTexts = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		message.role === "toolResult"
			? [message.content.map((block) => (block.type === "text" ? block.text : "")).join("")]
			: [],
	)

const makeMemoryStorage = () => {
	const data = new Map<string, unknown>()
	const kv = {
		get: <T>(key: string): T | undefined => data.get(key) as T | undefined,
		put: (key: string, value: unknown) => {
			data.set(key, structuredClone(value))
		},
		delete: (key: string) => data.delete(key),
		list: <T>(options?: { readonly prefix?: string }): Iterable<[string, T]> => {
			const prefix = options?.prefix ?? ""
			const entries: Array<[string, T]> = []
			for (const [key, value] of data.entries()) {
				if (key.startsWith(prefix)) {
					entries.push([key, structuredClone(value) as T])
				}
			}
			return entries
		},
	}
	return {
		data,
		storage: {
			kv,
			transactionSync: <A>(action: () => A): A => action(),
			sync: async () => {},
			setAlarm: async () => {},
		},
	}
}

const makeWorkspaceTools = (): ReadonlyArray<WorkspaceTool> => [
	{ name: "read", description: "Read a file.", parameters: { type: "object", properties: {} } },
	{ name: "write", description: "Write a file.", parameters: { type: "object", properties: {} } },
]

type ChildModelHandler = (
	model: Model<Api>,
	context: TranscriptContext,
	signal?: AbortSignal,
) => Promise<AssistantMessage>

const makeSubagentFixture = (options: {
	readonly handler: ChildModelHandler
	readonly record?: ModelUsageRecorder
	readonly workspaceExec?: (
		turn: number,
		call: WorkspaceToolCall,
		taskId: number,
		signal?: AbortSignal,
	) => Promise<{ content: Array<{ type: "text"; text: string }>; isError: boolean }>
	readonly extraTools?: ReadonlyArray<{ readonly name: string; readonly description: string }>
}) => {
	const { data, storage } = makeMemoryStorage()
	const cancelled = new Set<string>()
	const calls = turnCalls()
	const actions = makeHarnessToolActions(
		storage,
		(id) => cancelled.has(id),
		() => calls,
	)
	const executedWorkspace = vi.fn(
		options.workspaceExec ??
			(async (_turn: number, call: WorkspaceToolCall) => ({
				content: [{ type: "text" as const, text: `ran:${call.name}:${call.id}` }],
				isError: false,
			})),
	)
	const managed = makeManagedToolHost({
		workspace: makeWorkspaceTools(),
		executeWorkspace: executedWorkspace,
		actions,
		saveFiles: async () => true,
		createMcp: () => ({
			publish: () => true,
			discover: async () => {},
			managedTools: () => [],
			mcpErrors: () => [],
		}),
	})
	const begun: Array<BeginUsageInput> = []
	const settled: Array<SettleUsageInput> = []
	const recorder: ModelUsageRecorder = options.record ?? {
		begin: async (input) => {
			begun.push(input)
		},
		settle: async (receipt) => {
			settled.push(receipt)
		},
	}
	const receipts = makeKeyedProviderUsageReceipts(storage, SUBAGENT_RECEIPT_PREFIX, recorder)
	const usageTracker = makeSubagentUsageTracker(storage)
	const scriptedModels = makeScriptedPiModels(options.handler)
	const outerHost =
		options.extraTools === undefined
			? managed
			: {
					...managed,
					list: async (request: HarnessTurnRequest, signal?: AbortSignal) => [
						...(await managed.list(request, signal)),
						...options.extraTools!.map((tool) => ({
							...tool,
							parameters: { type: "object" as const, properties: {} },
						})),
					],
				}
	const host = withHarnessSubagents({
		host: outerHost,
		childHost: managed,
		actions,
		storage,
		session: SESSION_ID,
		providerConfig: { env: { OPENAI_API_KEY: "sk-test" } },
		receipts,
		usageTracker,
		createModels: () => scriptedModels,
	})
	return {
		data,
		storage,
		cancelled,
		actions,
		managed,
		host,
		receipts,
		usageTracker,
		executedWorkspace,
		begun,
		settled,
	}
}

describe("makeKeyedProviderUsageReceipts", () => {
	it("allows concurrent parallel model requests without colliding and sweeps orphaned receipts on recovery", async () => {
		const { data, storage } = makeMemoryStorage()
		const begun: Array<string> = []
		const settled: Array<SettleUsageInput> = []
		const recorder: ModelUsageRecorder = {
			begin: async (input) => {
				begun.push(input.request_id)
			},
			settle: async (receipt) => {
				settled.push(receipt)
			},
		}

		// Simulate an orphan left behind by a prior crashed isolate.
		const orphan: SettleUsageInput = {
			session_id: SESSION_ID,
			request_id: "orphan-req",
			usage_known: false,
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_creation_5m_input_tokens: 0,
			cache_creation_1h_input_tokens: 0,
			cost: { type: "unknown", micro_usd: null },
		}
		storage.kv.put(`${SUBAGENT_RECEIPT_PREFIX}orphan-req`, orphan)

		const receipts = makeKeyedProviderUsageReceipts(storage, SUBAGENT_RECEIPT_PREFIX, recorder)
		const gate = Promise.withResolvers<void>()
		let inFlight = 0
		let peakInFlight = 0

		const runRequest = async (id: string) => {
			await receipts.begin({
				session_id: SESSION_ID,
				request_id: id,
				turn: 1,
				provider: "openai",
				model: "gpt-4o-mini",
				pricing_json: "{}",
			})
			await receipts.beforeDispatch(SESSION_ID, id)
			inFlight += 1
			peakInFlight = Math.max(peakInFlight, inFlight)
			if (inFlight === 3) {
				// Recover while 3 live requests are active must NOT touch the 3 active receipts.
				await receipts.recover()
				gate.resolve()
			}
			await gate.promise
			inFlight -= 1
			await receipts.settle({
				...orphan,
				request_id: id,
				usage_known: true,
				input_tokens: 10,
				output_tokens: 5,
				cost: { type: "catalog_estimate", micro_usd: 1 },
			})
		}

		await Promise.all([runRequest("req-1"), runRequest("req-2"), runRequest("req-3")])
		expect(peakInFlight).toBe(3)
		expect(begun.sort()).toEqual(["req-1", "req-2", "req-3"])
		expect(settled.map((r) => r.request_id).sort()).toEqual([
			"orphan-req",
			"req-1",
			"req-2",
			"req-3",
		])
		expect([...data.keys()].filter((k) => k.startsWith(SUBAGENT_RECEIPT_PREFIX))).toEqual([])
	})

	it("wires subagent keyed receipts into makeHarnessUsageReceipts.recover", async () => {
		const { data, storage } = makeMemoryStorage()
		const settled: Array<string> = []
		storage.kv.put(`${SUBAGENT_RECEIPT_PREFIX}crashed-1`, {
			session_id: SESSION_ID,
			request_id: "crashed-1",
			usage_known: false,
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_creation_5m_input_tokens: 0,
			cache_creation_1h_input_tokens: 0,
			cost: { type: "unknown", micro_usd: null },
		})
		const harnessReceipts = makeHarnessUsageReceipts(storage, {
			begin: async () => {},
			settle: async (receipt) => {
				settled.push(receipt.request_id)
			},
		})
		await harnessReceipts.recover()
		expect(settled).toEqual(["crashed-1"])
		expect(data.has(`${SUBAGENT_RECEIPT_PREFIX}crashed-1`)).toBe(false)
	})
})

describe("withHarnessSubagents", () => {
	it("runs copy-of-self and listed agents with distinct prompts, models, tools, and subagent_id tagging", async () => {
		const observed: Array<{ system: string; model: string; tools: ReadonlyArray<string> }> = []
		const fixture = makeSubagentFixture({
			extraTools: [{ name: "codemode", description: "Script runner." }],
			handler: async (model, context) => {
				const system = extractSystemText(context)
				const tools = getCurrentTools(context.messages).map(({ name }) => name)
				const results = resultTexts(context)
				if (results.length === 0) {
					observed.push({ system, model: model.id, tools })
					if (extractLastUserText(context) === "read-file") {
						return toolCalls(model, [{ id: "child_r1", name: "read", arguments: {} }], 10, 5)
					}
					return makeAssistantReply(model, null, `listed:${model.id}`, 12, 8)
				}
				return makeAssistantReply(model, null, `read-result:${results[0]}`, 7, 3)
			},
		})

		const request: HarnessTurnRequest = {
			...baseRequest,
			systemContext: `Extra workspace notes.\n\n${rosterSection({
				maxConcurrent: 2,
				agents: [
					{
						name: "reviewer",
						description: "Reviews code.",
						system: "You review strictly.",
						provider: "openai",
						modelId: "gpt-4o",
						builtins: { default: { enabled: false }, tools: { read: { enabled: true } } },
					},
				],
			})}`,
			subagents: {
				maxConcurrent: 2,
				agents: [
					{
						name: "reviewer",
						description: "Reviews code.",
						system: "You review strictly.",
						provider: "openai",
						modelId: "gpt-4o",
						builtins: { default: { enabled: false }, tools: { read: { enabled: true } } },
					},
				],
			},
		}

		const offered = await fixture.host.list(request)
		expect(offered.map(({ name }) => name)).toContain(SUBAGENT_TOOL_NAME)
		expect(offered.find(({ name }) => name === SUBAGENT_TOOL_NAME)?.parallel).toBe(true)

		// Copy-of-self: inherits parent system + clean systemContext (without rosterSection),
		// excludes codemode & subagent (depth 1), tags child tool events with parent subagent tool_use_id.
		const copyOutcome = await fixture.host.call(
			request,
			{ id: "call_copy", name: SUBAGENT_TOOL_NAME, arguments: { task: "read-file" } },
			new AbortController().signal,
		)
		expect(copyOutcome).toMatchObject({
			kind: "result",
			result: {
				isError: false,
				content: [{ type: "text", text: expect.stringContaining("read-result:ran:read:") }],
			},
		})

		// Listed agent: uses its own system, model, and restricted builtins only.
		const listedOutcome = await fixture.host.call(
			request,
			{
				id: "call_listed",
				name: SUBAGENT_TOOL_NAME,
				arguments: { task: "review", agent: "reviewer" },
			},
			new AbortController().signal,
		)
		expect(listedOutcome).toMatchObject({
			kind: "result",
			result: {
				isError: false,
				content: [{ type: "text", text: "listed:gpt-4o" }],
			},
		})

		// Unknown agent returns clear error listing available names.
		const unknownOutcome = await fixture.host.call(
			request,
			{
				id: "call_unknown",
				name: SUBAGENT_TOOL_NAME,
				arguments: { task: "review", agent: "nobody" },
			},
			new AbortController().signal,
		)
		expect(unknownOutcome).toMatchObject({
			kind: "result",
			result: {
				isError: true,
				content: [
					{
						type: "text",
						text: "There is no agent named nobody. Name one of: reviewer, or leave out agent.",
					},
				],
			},
		})

		// Private visibility (codemode isolation) refuses calling subagent.
		const privateOutcome = await fixture.host.call(
			request,
			{ id: "call_script", name: SUBAGENT_TOOL_NAME, arguments: { task: "escape" } },
			new AbortController().signal,
			"private",
		)
		expect(privateOutcome).toMatchObject({
			kind: "result",
			result: { isError: true },
		})

		// Verify depth-1 & roster stripping on copy-of-self, and listed isolation.
		expect(observed).toHaveLength(2)
		expect(observed[0]?.system).toContain("You coordinate.")
		expect(observed[0]?.system).toContain("Extra workspace notes.")
		expect(observed[0]?.system).toContain(SUBAGENT_NOTE)
		expect(observed[0]?.system).not.toContain("Delegate self-contained tasks")
		expect(observed[0]?.tools).toEqual(["read", "write"])
		expect(observed[0]?.tools).not.toContain(SUBAGENT_TOOL_NAME)
		expect(observed[0]?.tools).not.toContain("codemode")

		expect(observed[1]?.system).toContain("You review strictly.")
		expect(observed[1]?.system).not.toContain("You coordinate.")
		expect(observed[1]?.model).toBe("gpt-4o")
		expect(observed[1]?.tools).toEqual(["read"])

		// Verify emitted tool events include subagent_id on the child `read` call.
		const events = fixture.actions.events(request)
		const subagentUse = events.find(
			(event) => event.type === "tool_use" && event.name === SUBAGENT_TOOL_NAME,
		)
		expect(subagentUse).toBeDefined()
		expect(subagentUse).not.toHaveProperty("subagent_id")
		const childEvents = events.filter((event) => event.subagent_id !== undefined)
		expect(childEvents).toMatchObject([
			{ type: "tool_use", name: "read", subagent_id: subagentUse?.tool_use_id },
			{ type: "tool_result", is_error: false, subagent_id: subagentUse?.tool_use_id },
		])

		// Verify accumulated subagent usage matches all 3 child model calls: (10+7+12=29, 5+3+8=16).
		expect(fixture.usageTracker.read(request.operationId)).toEqual({
			input_tokens: 29,
			output_tokens: 16,
		})
	})

	it("runs parallel subagents concurrently up to maxConcurrent and refuses excess calls", async () => {
		let started = 0
		const bothStarted = Promise.withResolvers<void>()
		const fixture = makeSubagentFixture({
			handler: async (model, context) => {
				started += 1
				if (started === 2) {
					bothStarted.resolve()
				}
				await bothStarted.promise
				return makeAssistantReply(model, null, `done:${extractLastUserText(context)}`, 5, 3)
			},
		})
		const request: HarnessTurnRequest = {
			...baseRequest,
			subagents: { maxConcurrent: 2 },
		}
		const signal = new AbortController().signal
		const [first, second, third] = await Promise.all([
			fixture.host.call(
				request,
				{ id: "s1", name: SUBAGENT_TOOL_NAME, arguments: { task: "a" } },
				signal,
			),
			fixture.host.call(
				request,
				{ id: "s2", name: SUBAGENT_TOOL_NAME, arguments: { task: "b" } },
				signal,
			),
			fixture.host.call(
				request,
				{ id: "s3", name: SUBAGENT_TOOL_NAME, arguments: { task: "c" } },
				signal,
			),
		])
		expect(started).toBe(2)
		const texts = [first, second, third].map((outcome) =>
			outcome.kind === "result" && outcome.result.content[0]?.type === "text"
				? outcome.result.content[0].text
				: "",
		)
		expect(texts).toContain("done:a")
		expect(texts).toContain("done:b")
		expect(texts).toContain(
			"At most 2 subagents run at once. Call subagent again after these finish.",
		)
		expect(fixture.begun).toHaveLength(2)
		expect(fixture.settled).toHaveLength(2)
	})

	it("returns a clear error for custom harness external model copy-of-self while allowing listed catalog agents", async () => {
		const fixture = makeSubagentFixture({
			handler: async (model) => makeAssistantReply(model, null, `catalog:${model.id}`, 4, 2),
		})
		const externalCustomRequest: HarnessTurnRequest = {
			...baseRequest,
			harness: "custom",
			provider: "custom",
			modelId: "my-external-endpoint-model",
			subagents: {
				maxConcurrent: 2,
				agents: [
					{
						name: "helper",
						system: "You help.",
						provider: "openai",
						modelId: "gpt-4o-mini",
					},
				],
			},
		}
		const signal = new AbortController().signal
		const copyResult = await fixture.host.call(
			externalCustomRequest,
			{ id: "c1", name: SUBAGENT_TOOL_NAME, arguments: { task: "self" } },
			signal,
		)
		expect(copyResult).toMatchObject({
			kind: "result",
			result: {
				isError: true,
				content: [
					{
						type: "text",
						text: "Copy-of-self subagents require a catalog model. Specify one of the listed agents: helper.",
					},
				],
			},
		})

		const listedResult = await fixture.host.call(
			externalCustomRequest,
			{ id: "c2", name: SUBAGENT_TOOL_NAME, arguments: { task: "help", agent: "helper" } },
			signal,
		)
		expect(listedResult).toMatchObject({
			kind: "result",
			result: {
				isError: false,
				content: [{ type: "text", text: "catalog:gpt-4o-mini" }],
			},
		})

		// A custom harness using a Checkfu-managed catalog model (`checkfu/<provider>/<model>`) allows copy-of-self.
		const managedCustomRequest: HarnessTurnRequest = {
			...externalCustomRequest,
			modelId: "checkfu/openai/gpt-4o-mini",
		}
		const managedCopyResult = await fixture.host.call(
			managedCustomRequest,
			{ id: "c3", name: SUBAGENT_TOOL_NAME, arguments: { task: "self-managed" } },
			signal,
		)
		expect(managedCopyResult).toMatchObject({
			kind: "result",
			result: {
				isError: false,
				content: [{ type: "text", text: "catalog:gpt-4o-mini" }],
			},
		})
	})

	it("disables subagent tool completely when repliesOnly is true", async () => {
		const fixture = makeSubagentFixture({
			handler: async (model) => makeAssistantReply(model, null, "never", 1, 1),
		})
		const request: HarnessTurnRequest = {
			...baseRequest,
			repliesOnly: true,
			subagents: { maxConcurrent: 2 },
		}
		expect((await fixture.host.list(request)).map(({ name }) => name)).not.toContain(
			SUBAGENT_TOOL_NAME,
		)
		expect(
			await fixture.host.call(
				request,
				{ id: "s_ro", name: SUBAGENT_TOOL_NAME, arguments: { task: "nope" } },
				new AbortController().signal,
			),
		).toMatchObject({
			kind: "result",
			result: {
				isError: true,
				content: [{ type: "text", text: "Subagents are not available in this session." }],
			},
		})
	})

	it("propagates ModelSpendRefused cleanly without dispatching to the provider", async () => {
		const handler = vi.fn(async (model: Model<Api>) =>
			makeAssistantReply(model, null, "should not run", 1, 1),
		)
		const fixture = makeSubagentFixture({
			handler,
			record: {
				begin: async () => {
					throw new ModelSpendRefused({ reason: "budget_reached" })
				},
				settle: async () => {},
			},
		})
		const request: HarnessTurnRequest = {
			...baseRequest,
			subagents: { maxConcurrent: 1 },
		}
		const outcome = await fixture.host.call(
			request,
			{ id: "s_spend", name: SUBAGENT_TOOL_NAME, arguments: { task: "work" } },
			new AbortController().signal,
		)
		expect(handler).not.toHaveBeenCalled()
		expect(outcome).toMatchObject({
			kind: "result",
			result: {
				isError: true,
				content: [{ type: "text", text: MODEL_SPEND_REFUSAL_MESSAGE }],
			},
		})
	})

	it("aborts active child model calls when the call or turn signal aborts", async () => {
		const started = Promise.withResolvers<void>()
		let observedSignal: AbortSignal | undefined
		const fixture = makeSubagentFixture({
			handler: async (_model, _context, signal) => {
				observedSignal = signal
				started.resolve()
				return new Promise<AssistantMessage>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				})
			},
		})
		const controller = new AbortController()
		const request: HarnessTurnRequest = {
			...baseRequest,
			subagents: { maxConcurrent: 1 },
		}
		const pending = fixture.host.call(
			request,
			{ id: "s_abort", name: SUBAGENT_TOOL_NAME, arguments: { task: "wait" } },
			controller.signal,
		)
		await started.promise
		controller.abort()
		await expect(pending).rejects.toThrow()
		expect(observedSignal?.aborted).toBe(true)
	})
})

describe("SteppedHarness + AlternateTurns resumable subagent pauses and usage aggregation", () => {
	it("resumes an always_ask pause (and a second sequential pause) inside a subagent without re-running earlier rounds and aggregates usage across pause and reply", async () => {
		const { data, storage } = makeMemoryStorage()
		const cancelled = new Set<string>()
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			(id) => cancelled.has(id),
			() => calls,
		)
		const workspaceCalls: Array<string> = []
		const managed = makeManagedToolHost({
			workspace: makeWorkspaceTools(),
			executeWorkspace: async (_turn, call) => {
				workspaceCalls.push(call.name)
				return {
					content: [{ type: "text", text: `ok:${call.name}:${workspaceCalls.length}` }],
					isError: false,
				}
			},
			actions,
			saveFiles: async () => true,
			createMcp: () => ({
				publish: () => true,
				discover: async () => {},
				managedTools: () => [],
				mcpErrors: () => [],
			}),
		})
		const usageTracker = makeSubagentUsageTracker(storage)
		const receipts = makeKeyedProviderUsageReceipts(storage, SUBAGENT_RECEIPT_PREFIX, {
			begin: async () => {},
			settle: async () => {},
		})
		let childModelRounds = 0
		const scriptedModels = makeScriptedPiModels(async (model, context) => {
			childModelRounds += 1
			const results = resultTexts(context)
			if (results.length === 0) {
				// Round 0: automatic read (must NOT re-run after pause!)
				return toolCalls(model, [{ id: "c_read", name: "read", arguments: {} }], 10, 5)
			}
			if (results.length === 1) {
				// Round 1: first always_ask write
				return toolCalls(model, [{ id: "c_w1", name: "write", arguments: { step: 1 } }], 20, 10)
			}
			if (results.length === 2) {
				// Round 2: second sequential always_ask write
				return toolCalls(model, [{ id: "c_w2", name: "write", arguments: { step: 2 } }], 30, 15)
			}
			// Round 3: final answer
			return makeAssistantReply(model, null, `final:${results.join(",")}`, 40, 20)
		})
		const subagentHost = withHarnessSubagents({
			host: managed,
			childHost: managed,
			actions,
			storage,
			session: SESSION_ID,
			providerConfig: { env: { OPENAI_API_KEY: "sk-test" } },
			receipts,
			usageTracker,
			createModels: () => scriptedModels,
		})

		let parentSteps = 0
		const turns = makeAlternateTurns(
			storage,
			{
				isCancelled: (id) => cancelled.has(id),
				markCancelled: (id) => {
					cancelled.add(id)
				},
			},
			async () => true,
			async (first) =>
				openSteppedHarness(
					{
						ctx: { id: { name: SESSION_ID }, storage },
						first,
						tools: subagentHost,
						history: () => [],
						restoreWorkspace: actions.restoreWorkspace,
					},
					{
						kind: "custom",
						maximumCalls: 16,
						fits: () => true,
						toolResult: (call, result, truncated) => ({
							id: call.id,
							name: call.name,
							arguments: call.arguments,
							text: result.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
							is_error: result.isError,
							...(truncated === undefined ? {} : { truncated }),
						}),
						exchange: async (step) => {
							parentSteps += 1
							if (step.tool_results.length === 0) {
								return {
									type: "tool_call",
									id: "parent_sub1",
									name: SUBAGENT_TOOL_NAME,
									arguments: { task: "read then write twice" },
								}
							}
							return {
								ok: true,
								reply: {
									thinking: null,
									text: `parent got: ${step.tool_results[0]?.text ?? ""}`,
									input_tokens: 100,
									output_tokens: 50,
									stop_reason: { type: "end_turn" },
								},
							}
						},
					},
				),
			actions,
			{
				supportsImageInput: () => false,
				graceMs: 1000,
				markNativeCancelled: () => {},
				reset: async () => {},
				keepAlive: () => {},
				mcpErrors: () => [],
				subagentUsage: usageTracker,
				cleanupOperation: (id) => {
					subagentHost.cleanupOperation(id)
					clearSubagentOperationState(storage, id)
				},
			},
		)

		const request: HarnessTurnRequest = {
			...baseRequest,
			harness: "custom",
			provider: "openai",
			modelId: "gpt-4o-mini",
			subagents: { maxConcurrent: 1 },
			builtins: { tools: { write: { policy: "always_ask" } } },
		}

		// Pause 1: read ran once, first write paused with subagent_id.
		const paused1 = await turns.run(request)
		expect(paused1).toMatchObject({
			ok: "paused",
			calls: [
				{
					awaits: "confirmation",
					name: "write",
					mcp_server_name: BUILTIN_TOOL_SERVER,
					input: { step: 1 },
					subagent_id: "tu_1_1",
				},
			],
		})
		expect(workspaceCalls).toEqual(["read"])
		expect(childModelRounds).toBe(2)

		// Charge pause 1 usage: child rounds 0+1 = (10+20=30, 5+10=15).
		const call1Id = paused1.ok === "paused" ? (paused1.calls[0]?.tool_use_id ?? "") : ""
		expect(turns.pauseUsage("turn:1", call1Id, 1)).toEqual({
			input_tokens: 30,
			output_tokens: 15,
		})

		// Approve write #1 and resume -> runs write #1, hits write #2 pause WITHOUT re-running read!
		expect(turns.answerCall(call1Id, { type: "confirmation", allow: true, deny_message: "" })).toBe(
			"delivered",
		)
		const paused2 = await turns.recover("turn:1", 2)
		expect(paused2).toMatchObject({
			ok: "paused",
			calls: [
				{
					awaits: "confirmation",
					name: "write",
					mcp_server_name: BUILTIN_TOOL_SERVER,
					input: { step: 2 },
					subagent_id: "tu_1_1",
				},
			],
		})
		expect(workspaceCalls).toEqual(["read", "write"])
		expect(childModelRounds).toBe(3)
		const call2Id = paused2?.ok === "paused" ? (paused2.calls[0]?.tool_use_id ?? "") : ""
		expect(call2Id).not.toBe(call1Id)
		expect(turns.pauseUsage("turn:1", call2Id, 2)).toEqual({
			input_tokens: 30,
			output_tokens: 15,
		})

		// Approve write #2 and resume -> finishes child & parent!
		expect(turns.answerCall(call2Id, { type: "confirmation", allow: true, deny_message: "" })).toBe(
			"delivered",
		)
		const settled = await turns.recover("turn:1", 3)
		expect(settled).toMatchObject({
			ok: true,
			reply: {
				text: "parent got: final:ok:read:1,ok:write:2,ok:write:3",
				// Parent (100, 50) + child round 3 (40, 20) — rounds 0..2 already charged in pauseUsage!
				input_tokens: 140,
				output_tokens: 70,
			},
		})
		expect(workspaceCalls).toEqual(["read", "write", "write"])
		expect(childModelRounds).toBe(4)
		expect(parentSteps).toBe(2)

		// Persisted subagent-state and subagent-usage cleaned up after terminal settlement.
		expect([...data.keys()].filter((key) => key.startsWith("subagent-state:"))).toEqual([])
		expect([...data.keys()].filter((key) => key.startsWith("subagent-usage:"))).toEqual([])
	})

	it("handles denied confirmation and usageIsSegmentTotal native-style aggregation without double counting", async () => {
		const { data, storage } = makeMemoryStorage()
		const cancelled = new Set<string>()
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			(id) => cancelled.has(id),
			() => calls,
		)
		const executed = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "ran" }],
			isError: false,
		}))
		const managed = makeManagedToolHost({
			workspace: makeWorkspaceTools(),
			executeWorkspace: executed,
			actions,
			saveFiles: async () => true,
			createMcp: () => ({
				publish: () => true,
				discover: async () => {},
				managedTools: () => [],
				mcpErrors: () => [],
			}),
		})
		const usageTracker = makeSubagentUsageTracker(storage)
		const receipts = makeKeyedProviderUsageReceipts(storage, SUBAGENT_RECEIPT_PREFIX, {
			begin: async () => {},
			settle: async () => {},
		})
		const scriptedModels = makeScriptedPiModels(async (model, context) => {
			const results = resultTexts(context)
			if (results.length === 0) {
				return toolCalls(
					model,
					[{ id: "deny_w1", name: "write", arguments: { path: "/x" } }],
					15,
					5,
				)
			}
			return makeAssistantReply(model, null, `after-deny:${results[0]}`, 20, 10)
		})
		const subagentHost = withHarnessSubagents({
			host: managed,
			childHost: managed,
			actions,
			storage,
			session: SESSION_ID,
			providerConfig: { env: { OPENAI_API_KEY: "sk-test" } },
			receipts,
			usageTracker,
			createModels: () => scriptedModels,
		})

		const segmentTotals = new Map([
			[1, { input_tokens: 100, output_tokens: 40 }],
			[2, { input_tokens: 60, output_tokens: 20 }],
		])
		const turns = makeAlternateTurns(
			storage,
			{
				isCancelled: (id) => cancelled.has(id),
				markCancelled: (id) => {
					cancelled.add(id)
				},
			},
			async () => true,
			async (first) => {
				const stepped = openSteppedHarness(
					{
						ctx: { id: { name: SESSION_ID }, storage },
						first,
						tools: subagentHost,
						history: () => [],
						restoreWorkspace: actions.restoreWorkspace,
					},
					{
						kind: "native",
						maximumCalls: 16,
						fits: () => true,
						toolResult: (call, result, truncated) => ({
							id: call.id,
							name: call.name,
							arguments: call.arguments,
							text: result.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
							is_error: result.isError,
							...(truncated === undefined ? {} : { truncated }),
						}),
						exchange: async (step) => {
							if (step.tool_results.length === 0) {
								return {
									type: "tool_call",
									id: "native_sub1",
									name: SUBAGENT_TOOL_NAME,
									arguments: { task: "try write" },
								}
							}
							return {
								ok: true,
								reply: {
									thinking: null,
									text: step.tool_results[0]?.text ?? "",
									input_tokens: 0,
									output_tokens: 0,
									stop_reason: { type: "end_turn" },
								},
							}
						},
					},
				)
				return {
					...stepped,
					usageIsSegmentTotal: true as const,
					settle: async (req, signal, segment = 1) => {
						const res = await stepped.settle(req, signal, segment)
						if (res === null) {
							return null
						}
						const usage = segmentTotals.get(segment) ?? { input_tokens: 0, output_tokens: 0 }
						if (res.ok === "paused") {
							return { ...res, model_usage: usage }
						}
						if (res.ok) {
							return { ...res, reply: { ...res.reply, ...usage } }
						}
						return res
					},
				}
			},
			actions,
			{
				supportsImageInput: () => false,
				graceMs: 1000,
				markNativeCancelled: () => {},
				reset: async () => {},
				keepAlive: () => {},
				mcpErrors: () => [],
				subagentUsage: usageTracker,
				cleanupOperation: (id) => {
					subagentHost.cleanupOperation(id)
					clearSubagentOperationState(storage, id)
				},
			},
		)

		const paused = await turns.run({
			...baseRequest,
			harness: "claude-code",
			subagents: { maxConcurrent: 1 },
			builtins: { tools: { write: { policy: "always_ask" } } },
		})
		expect(paused).toMatchObject({
			ok: "paused",
			calls: [{ name: "write", subagent_id: "tu_1_1" }],
		})
		const callId = paused.ok === "paused" ? (paused.calls[0]?.tool_use_id ?? "") : ""
		// Segment 1 total: parent (100, 40) + child round 0 (15, 5) = (115, 45).
		expect(turns.pauseUsage("turn:1", callId, 1)).toEqual({
			input_tokens: 115,
			output_tokens: 45,
		})
		expect(
			turns.answerCall(callId, { type: "confirmation", allow: false, deny_message: "no writes" }),
		).toBe("delivered")

		const settled = await turns.recover("turn:1", 2)
		expect(settled).toMatchObject({
			ok: true,
			reply: {
				text: "after-deny:The user denied this call: no writes",
				// Segment 2 total: parent (60, 20) + child round 1 (20, 10) = (80, 30).
				input_tokens: 80,
				output_tokens: 30,
			},
		})
		expect(executed).not.toHaveBeenCalled()
		expect(settled?.ok === true ? settled.tool_events : []).toContainEqual(
			expect.objectContaining({
				type: "tool_result",
				tool_use_id: callId,
				subagent_id: "tu_1_1",
				is_error: true,
				rejected: "blocked",
			}),
		)
		expect([...data.keys()].filter((key) => key.startsWith("subagent-"))).toEqual([])
	})

	it("supports custom tool (awaits: result) pauses inside a copy-of-self subagent", async () => {
		const { storage } = makeMemoryStorage()
		const cancelled = new Set<string>()
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			(id) => cancelled.has(id),
			() => calls,
		)
		const managed = makeManagedToolHost({
			workspace: makeWorkspaceTools(),
			executeWorkspace: async () => ({ content: [{ type: "text", text: "ws" }], isError: false }),
			actions,
			saveFiles: async () => true,
			createMcp: () => ({
				publish: () => true,
				discover: async () => {},
				managedTools: () => [],
				mcpErrors: () => [],
			}),
		})
		const usageTracker = makeSubagentUsageTracker(storage)
		const receipts = makeKeyedProviderUsageReceipts(storage, SUBAGENT_RECEIPT_PREFIX, {
			begin: async () => {},
			settle: async () => {},
		})
		const scriptedModels = makeScriptedPiModels(async (model, context) => {
			const results = resultTexts(context)
			if (results.length === 0) {
				return toolCalls(
					model,
					[{ id: "ct1", name: "lookup_order", arguments: { id: "42" } }],
					8,
					4,
				)
			}
			return makeAssistantReply(model, null, `order:${results[0]}`, 6, 3)
		})
		const subagentHost = withHarnessSubagents({
			host: managed,
			childHost: managed,
			actions,
			storage,
			session: SESSION_ID,
			providerConfig: { env: { OPENAI_API_KEY: "sk-test" } },
			receipts,
			usageTracker,
			createModels: () => scriptedModels,
		})

		const turns = makeAlternateTurns(
			storage,
			{
				isCancelled: (id) => cancelled.has(id),
				markCancelled: (id) => {
					cancelled.add(id)
				},
			},
			async () => true,
			async (first) =>
				openSteppedHarness(
					{
						ctx: { id: { name: SESSION_ID }, storage },
						first,
						tools: subagentHost,
						history: () => [],
						restoreWorkspace: actions.restoreWorkspace,
					},
					{
						kind: "custom",
						maximumCalls: 16,
						fits: () => true,
						toolResult: (call, result) => ({
							id: call.id,
							name: call.name,
							arguments: call.arguments,
							text: result.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
							is_error: result.isError,
						}),
						exchange: async (step) =>
							step.tool_results.length === 0
								? {
										type: "tool_call",
										id: "sub_ct",
										name: SUBAGENT_TOOL_NAME,
										arguments: { task: "lookup 42" },
									}
								: {
										ok: true,
										reply: {
											thinking: null,
											text: step.tool_results[0]?.text ?? "",
											input_tokens: 5,
											output_tokens: 2,
											stop_reason: { type: "end_turn" },
										},
									},
					},
				),
			actions,
			{
				supportsImageInput: () => false,
				graceMs: 1000,
				markNativeCancelled: () => {},
				reset: async () => {},
				keepAlive: () => {},
				mcpErrors: () => [],
				subagentUsage: usageTracker,
				cleanupOperation: (id) => {
					subagentHost.cleanupOperation(id)
					clearSubagentOperationState(storage, id)
				},
			},
		)

		const paused = await turns.run({
			...baseRequest,
			harness: "custom",
			provider: "openai",
			modelId: "gpt-4o-mini",
			subagents: { maxConcurrent: 1 },
			tools: JSON.stringify([
				{
					type: "custom",
					name: "lookup_order",
					description: "Lookup order by ID.",
					input_schema: {
						type: "object",
						properties: { id: { type: "string" } },
						required: ["id"],
					},
				},
			]),
		})
		expect(paused).toMatchObject({
			ok: "paused",
			calls: [
				{
					awaits: "result",
					name: "lookup_order",
					input: { id: "42" },
					subagent_id: "tu_1_1",
				},
			],
		})
		const callId = paused.ok === "paused" ? (paused.calls[0]?.tool_use_id ?? "") : ""
		expect(turns.answerCall(callId, { type: "result", text: "shipped", is_error: false })).toBe(
			"delivered",
		)
		const settled = await turns.recover("turn:1")
		expect(settled).toMatchObject({
			ok: true,
			reply: { text: "order:shipped", input_tokens: 19, output_tokens: 9 },
		})
	})

	it("aggregates subagent ModelUsage into failed turn error.model_usage and cleans up on failure", async () => {
		const { data, storage } = makeMemoryStorage()
		const cancelled = new Set<string>()
		const calls = turnCalls()
		const actions = makeHarnessToolActions(
			storage,
			(id) => cancelled.has(id),
			() => calls,
		)
		const managed = makeManagedToolHost({
			workspace: makeWorkspaceTools(),
			executeWorkspace: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
			actions,
			saveFiles: async () => true,
			createMcp: () => ({
				publish: () => true,
				discover: async () => {},
				managedTools: () => [],
				mcpErrors: () => [],
			}),
		})
		const usageTracker = makeSubagentUsageTracker(storage)
		const receipts = makeKeyedProviderUsageReceipts(storage, SUBAGENT_RECEIPT_PREFIX, {
			begin: async () => {},
			settle: async () => {},
		})
		const scriptedModels = makeScriptedPiModels(async (model) =>
			makeAssistantReply(model, null, "child ok", 25, 12),
		)
		const subagentHost = withHarnessSubagents({
			host: managed,
			childHost: managed,
			actions,
			storage,
			session: SESSION_ID,
			providerConfig: { env: { OPENAI_API_KEY: "sk-test" } },
			receipts,
			usageTracker,
			createModels: () => scriptedModels,
		})

		const turns = makeAlternateTurns(
			storage,
			{
				isCancelled: (id) => cancelled.has(id),
				markCancelled: (id) => {
					cancelled.add(id)
				},
			},
			async () => true,
			async () => ({
				submit: async () => {},
				settle: async (req, signal) => {
					await subagentHost.call(
						req,
						{ id: "sub_fail", name: SUBAGENT_TOOL_NAME, arguments: { task: "run" } },
						signal,
					)
					return failedHarnessTurn("upstream_failed", "Parent failed after subagent.", false, {
						input_tokens: 10,
						output_tokens: 5,
					})
				},
				abort: async () => true,
				alarm: async () => {},
			}),
			actions,
			{
				supportsImageInput: () => false,
				graceMs: 1000,
				markNativeCancelled: () => {},
				reset: async () => {},
				keepAlive: () => {},
				mcpErrors: () => [],
				subagentUsage: usageTracker,
				cleanupOperation: (id) => {
					subagentHost.cleanupOperation(id)
					clearSubagentOperationState(storage, id)
				},
			},
		)

		const outcome = await turns.run({
			...baseRequest,
			harness: "deepseek",
			subagents: { maxConcurrent: 1 },
		})
		expect(outcome).toMatchObject({
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "upstream_failed",
				model_usage: { input_tokens: 35, output_tokens: 17 },
			},
		})
		expect([...data.keys()].filter((key) => key.startsWith("subagent-usage:"))).toEqual([])
	})
})

describe("AlternateSession end-to-end subagent wiring", () => {
	it("injects rosterSection, wires withHarnessSubagents before withRepliesOnly, resolves per-child credentials, and aggregates usage", async () => {
		const db = new DatabaseSync(":memory:")
		const { storage } = makeMemoryStorage()
		const sql = {
			exec: (query: string, ...args: ReadonlyArray<unknown>) => {
				const stmt = db.prepare(query)
				const bound = args as Array<SQLInputValue>
				return /^\s*SELECT/iu.test(query) ? stmt.all(...bound) : (stmt.run(...bound), [])
			},
		}
		const state = {
			id: { name: SESSION_ID },
			storage: {
				...storage,
				sql,
			},
			waitUntil: () => {},
			abort: () => {},
		} as unknown as Parameters<typeof makeAlternateSession>[0]["state"]

		const CustomStepPayload = Schema.Struct({
			system_context: Schema.optionalKey(Schema.String),
			tools: Schema.Array(Schema.Struct({ name: Schema.String })),
			tool_results: Schema.Array(Schema.Struct({ text: Schema.String })),
		})
		const decodeCustomStepPayload = Schema.decodeUnknownSync(
			Schema.fromJsonString(CustomStepPayload),
		)
		const seenCustomPayloads: Array<typeof CustomStepPayload.Type> = []
		const customFetch: typeof fetch = async (_input, init) => {
			const body = decodeCustomStepPayload(String(init?.body ?? "{}"))
			seenCustomPayloads.push(body)
			const toolResults = body.tool_results
			if (toolResults.length === 0) {
				return new Response(
					JSON.stringify({
						version: 1,
						type: "tool_call",
						id: "cust_sub_1",
						name: SUBAGENT_TOOL_NAME,
						arguments: { task: "summarize", agent: "summarizer" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)
			}
			return new Response(
				JSON.stringify({
					version: 1,
					type: "reply",
					text: `custom-got:${toolResults[0]?.text ?? ""}`,
					usage: { input_tokens: 4, output_tokens: 2 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)
		}

		const credentialFetches: Array<{ id: string; provider: string }> = []
		const fakeAnthropicSse = () =>
			new Response(
				[
					`event: message_start\ndata: ${JSON.stringify({
						type: "message_start",
						message: {
							id: "msg_child_1",
							type: "message",
							role: "assistant",
							model: "claude-sonnet-4-6",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 15, output_tokens: 0 },
						},
					})}\n\n`,
					`event: content_block_start\ndata: ${JSON.stringify({
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					})}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "child-summary" },
					})}\n\n`,
					`event: content_block_stop\ndata: ${JSON.stringify({
						type: "content_block_stop",
						index: 0,
					})}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({
						type: "message_delta",
						delta: { stop_reason: "end_turn", stop_sequence: null },
						usage: { output_tokens: 6 },
					})}\n\n`,
					`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
				].join(""),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			)

		const session = await Effect.runPromise(
			makeAlternateSession({
				state,
				workspace: () => ({
					enter: async () => true,
					declarations: async () => makeWorkspaceTools(),
					call: async () => ({ content: [{ type: "text", text: "ws" }], isError: false }),
					saveToolResultFiles: async () => true,
				}),
				providerConfig: { env: {} },
				usage: { begin: async () => {}, settle: async () => {} },
				modelCredentials: {
					has: async (id, provider) => id === "cred_child_anthropic" && provider === "anthropic",
					fetch: (id, provider) => {
						credentialFetches.push({ id, provider })
						return async () => fakeAnthropicSse()
					},
				},
				custom: {
					endpoint: "https://custom-harness.example/step",
					token: "secret-token",
					fetch: customFetch,
				},
			}),
		)

		const outcome = await Effect.runPromise(
			session.runTurn({
				harness: "custom",
				operationId: "turn:1",
				turn: 1,
				provider: "custom",
				modelId: "external-coordinator",
				system: "Coordinate.",
				systemContext: "Session context.",
				text: "Summarize via subagent.",
				unpublishedOperationIds: [],
				subagents: {
					maxConcurrent: 2,
					agents: [
						{
							name: "summarizer",
							description: "Writes concise summaries.",
							system: "Summarize concisely.",
							provider: "anthropic",
							modelId: "claude-sonnet-4-6",
							modelCredentialId: "cred_child_anthropic",
						},
					],
				},
			}),
		)

		expect(outcome).toMatchObject({
			ok: true,
			reply: {
				text: "custom-got:child-summary",
				input_tokens: 19,
				output_tokens: 8,
			},
		})
		expect(credentialFetches).toEqual([{ id: "cred_child_anthropic", provider: "anthropic" }])
		expect(seenCustomPayloads[0]?.system_context).toContain("Session context.")
		expect(seenCustomPayloads[0]?.system_context).toContain("Delegate self-contained tasks")
		expect(seenCustomPayloads[0]?.system_context).toContain(
			"- summarizer: Writes concise summaries.",
		)
		expect(seenCustomPayloads[0]?.tools.map(({ name }) => name)).toContain(SUBAGENT_TOOL_NAME)
		db.close()
	})
})
