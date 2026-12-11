import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { getCurrentTools } from "@earendil-works/pi-ai"
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it, vi } from "vitest"
import { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { actionsExtension } from "../src/Pi/PiActions.ts"
import {
	abortPiDurableTurn,
	answerPiDurableCall,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { subagentExtension } from "../src/Pi/Subagent.ts"
import { BUILTIN_TOOL_SERVER, builtinToolOf } from "../src/Protocol/BuiltinTools.ts"
import type { BuiltinTools } from "../src/Protocol/BuiltinTools.ts"
import type { Subagents } from "../src/Protocol/Subagents.ts"
import { SUBAGENT_TOOL_NAME } from "../src/Protocol/Subagents.ts"
import {
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"

const request = {
	operationId: "turn:1",
	unpublishedOperationIds: [],
	turn: 1,
	provider: "openai" as const,
	modelId: "gpt-4o-mini",
	system: "You coordinate.",
	text: "Delegate.",
}

const SUBAGENT = "You are a subagent"

const isChild = (context: TranscriptContext) => extractSystemText(context).includes(SUBAGENT)

const toolCalls = (
	model: Model<Api>,
	calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly arguments: object }>,
): AssistantMessage => ({
	...makeAssistantReply(model, null, "", 1, 1),
	content: calls.map((call) => ({
		type: "toolCall" as const,
		...call,
		arguments: { ...call.arguments },
	})),
	stopReason: "toolUse",
})

const resultTexts = (context: TranscriptContext) =>
	context.messages.flatMap((message) =>
		message.role === "toolResult"
			? [message.content.map((block) => (block.type === "text" ? block.text : "")).join("")]
			: [],
	)

const fixtureTools = (names: ReadonlyArray<string>) => {
	const execute = vi.fn(async (_args: unknown, api: { readonly callId: string }) => ({
		output: [{ type: "text" as const, text: `ran ${api.callId}` }],
	}))
	return {
		execute,
		extension: {
			name: "checkfu.workspace",
			tools: names.map((name) => ({
				name,
				description: `The ${name} fixture.`,
				parameters: { type: "object" as const, properties: {} },
				replay: "safe" as const,
				execute,
			})),
		},
	}
}

type Handler = (
	model: Model<Api>,
	context: TranscriptContext,
	signal?: AbortSignal,
) => Promise<AssistantMessage>

const open = async (handler: Handler) => {
	const { execute, extension } = fixtureTools(["read", "write"])
	const registry = createCheckfuRegistry()
	registry.install(extension)
	let config: Subagents | undefined
	let builtins: BuiltinTools | undefined
	const toolOf = (name: string) => builtinToolOf(builtins, name)
	registry.install(subagentExtension({ config: () => config }))
	registry.install(actionsExtension(toolOf))
	const backend = await createInMemoryPiDurableBackend(
		makeScriptedPiModels(handler),
		undefined,
		registry,
		undefined,
		{
			mcpToolOf: toolOf,
			publishMcp: async (published) => {
				config = published.subagents
				builtins = published.builtins
				return false
			},
		},
	)
	return { backend, execute }
}

const run = (
	backend: Awaited<ReturnType<typeof open>>["backend"],
	extra: Partial<HarnessTurnRequest> = {},
) => Effect.runPromise(runPiDurableTurn(backend, { ...request, ...extra }))

describe("the subagent configuration", () => {
	const decode = Schema.decodeUnknownSync(HarnessTurnRequest)

	it("is optional and bounds concurrency and the roster", () => {
		expect(decode(request)).not.toHaveProperty("subagents")
		expect(decode({ ...request, subagents: { maxConcurrent: 8 } }).subagents).toEqual({
			maxConcurrent: 8,
		})
		expect(() => decode({ ...request, subagents: { maxConcurrent: 0 } })).toThrow()
		expect(() => decode({ ...request, subagents: { maxConcurrent: 9 } })).toThrow()
		const agent = { name: "reviewer", system: null, provider: "openai", modelId: "gpt-4o" }
		expect(() =>
			decode({ ...request, subagents: { maxConcurrent: 1, agents: [agent, agent] } }),
		).toThrow(/listed once/u)
	})

	it("refuses a turn whose agents use two credentials for one provider", async () => {
		const { backend } = await open(async (model) => makeAssistantReply(model, null, "done", 1, 1))
		try {
			expect(
				await run(backend, {
					modelCredentialId: "cred_a",
					subagents: {
						maxConcurrent: 1,
						agents: [
							{
								name: "reviewer",
								system: null,
								provider: "openai",
								modelId: "gpt-4o",
								modelCredentialId: "cred_b",
							},
						],
					},
				}),
			).toMatchObject({
				ok: false,
				error: { error_type: "subagent_credential_conflict", terminal: true },
			})
		} finally {
			await backend.close()
		}
	})
})

describe("a turn without subagents", () => {
	it("does not offer the subagent tool", async () => {
		const seen: Array<ReadonlyArray<string>> = []
		const { backend } = await open(async (model, context) => {
			seen.push(getCurrentTools(context.messages).map(({ name }) => name))
			expect(extractSystemText(context)).not.toContain("Delegate self-contained tasks")
			return makeAssistantReply(model, null, "done", 1, 1)
		})
		try {
			expect(await run(backend)).toMatchObject({ ok: true, reply: { text: "done" } })
			expect(seen).toEqual([["read", "write"]])
		} finally {
			await backend.close()
		}
	})
})

describe("a subagent call", () => {
	it("runs a copy of the agent and returns its answer, counting its usage in the turn", async () => {
		const childTools: Array<ReadonlyArray<string>> = []
		const { backend } = await open(async (model, context) => {
			if (isChild(context)) {
				childTools.push(getCurrentTools(context.messages).map(({ name }) => name))
				expect(extractSystemText(context)).toContain("You coordinate.")
				return makeAssistantReply(model, null, `answer to ${extractLastUserText(context)}`, 10, 20)
			}
			const results = resultTexts(context)
			return results.length === 0
				? toolCalls(model, [{ id: "s1", name: SUBAGENT_TOOL_NAME, arguments: { task: "count" } }])
				: makeAssistantReply(model, null, `child said: ${results[0]}`, 1, 1)
		})
		try {
			const outcome = await run(backend, { subagents: { maxConcurrent: 2 } })
			expect(outcome).toMatchObject({
				ok: true,
				reply: { text: "child said: answer to count", input_tokens: 12, output_tokens: 22 },
				tool_events: [
					{ type: "tool_use", name: SUBAGENT_TOOL_NAME, input: { task: "count" } },
					{ type: "tool_result", is_error: false, content: [{ text: "answer to count" }] },
				],
			})
			expect(outcome.ok === true ? outcome.tool_events?.[0] : undefined).not.toHaveProperty(
				"subagent_id",
			)
			expect(childTools).toEqual([["read", "write"]])
		} finally {
			await backend.close()
		}
	})

	it("counts only the current turn's subagents in a later turn's usage", async () => {
		const { backend } = await open(async (model, context) => {
			if (isChild(context)) {
				return makeAssistantReply(model, null, "child answer", 10, 20)
			}
			const delegate = extractLastUserText(context) === "Delegate."
			return delegate && resultTexts(context).length === 0
				? toolCalls(model, [{ id: "s1", name: SUBAGENT_TOOL_NAME, arguments: { task: "count" } }])
				: makeAssistantReply(model, null, "done", 1, 1)
		})
		try {
			expect(await run(backend, { subagents: { maxConcurrent: 1 } })).toMatchObject({
				ok: true,
				reply: { input_tokens: 12, output_tokens: 22 },
			})
			expect(
				await run(backend, {
					operationId: "turn:2",
					turn: 2,
					text: "Answer directly.",
					subagents: { maxConcurrent: 1 },
				}),
			).toMatchObject({ ok: true, reply: { text: "done", input_tokens: 1, output_tokens: 1 } })
		} finally {
			await backend.close()
		}
	})

	it("runs subagents of one response in parallel up to the limit and refuses the rest", async () => {
		let started = 0
		let release: () => void = () => undefined
		const bothStarted = new Promise<void>((resolve) => {
			release = resolve
		})
		const { backend } = await open(async (model, context) => {
			if (isChild(context)) {
				started += 1
				if (started === 2) {
					release()
				}
				await bothStarted
				return makeAssistantReply(model, null, `done ${extractLastUserText(context)}`, 1, 1)
			}
			const results = resultTexts(context)
			return results.length === 0
				? toolCalls(
						model,
						["a", "b", "c"].map((task) => ({
							id: `s_${task}`,
							name: SUBAGENT_TOOL_NAME,
							arguments: { task },
						})),
					)
				: makeAssistantReply(model, null, results.join(" | "), 1, 1)
		})
		try {
			const outcome = await run(backend, { subagents: { maxConcurrent: 2 } })
			expect(outcome).toMatchObject({ ok: true })
			const text = outcome.ok === true ? outcome.reply.text : ""
			expect(text).toContain("done a")
			expect(text).toContain("done b")
			expect(text).toContain("At most 2 subagents run at once")
			expect(started).toBe(2)
		} finally {
			await backend.close()
		}
	})

	it("publishes the child's tool calls with the subagent call's ID", async () => {
		const { backend, execute } = await open(async (model, context) => {
			if (isChild(context)) {
				return resultTexts(context).length === 0
					? toolCalls(model, [{ id: "r1", name: "read", arguments: {} }])
					: makeAssistantReply(model, null, "read it", 1, 1)
			}
			return resultTexts(context).length === 0
				? toolCalls(model, [{ id: "s1", name: SUBAGENT_TOOL_NAME, arguments: { task: "read" } }])
				: makeAssistantReply(model, null, "done", 1, 1)
		})
		try {
			const outcome = await run(backend, { subagents: { maxConcurrent: 1 } })
			expect(outcome.ok).toBe(true)
			const events = outcome.ok === true ? (outcome.tool_events ?? []) : []
			const subagentUse = events.find(
				(event) => event.type === "tool_use" && event.name === SUBAGENT_TOOL_NAME,
			)
			const childEvents = events.filter((event) => event.subagent_id !== undefined)
			expect(childEvents).toMatchObject([
				{ type: "tool_use", name: "read", subagent_id: subagentUse?.tool_use_id },
				{ type: "tool_result", is_error: false, subagent_id: subagentUse?.tool_use_id },
			])
			expect(execute).toHaveBeenCalledTimes(1)
		} finally {
			await backend.close()
		}
	})

	it("pauses the turn when the child waits for a confirmation, and resumes once answered", async () => {
		const { backend, execute } = await open(async (model, context) => {
			if (isChild(context)) {
				return resultTexts(context).length === 0
					? toolCalls(model, [{ id: "w1", name: "write", arguments: { path: "/a" } }])
					: makeAssistantReply(model, null, `child saw ${resultTexts(context)[0]}`, 1, 1)
			}
			const results = resultTexts(context)
			return results.length === 0
				? toolCalls(model, [{ id: "s1", name: SUBAGENT_TOOL_NAME, arguments: { task: "write" } }])
				: makeAssistantReply(model, null, results[0] ?? "", 1, 1)
		})
		try {
			const paused = await run(backend, {
				subagents: { maxConcurrent: 1 },
				builtins: { tools: { write: { policy: "always_ask" } } },
			})
			expect(paused).toMatchObject({
				ok: "paused",
				calls: [
					{
						awaits: "confirmation",
						name: "write",
						mcp_server_name: BUILTIN_TOOL_SERVER,
						subagent_id: expect.stringMatching(/^tu_1_/u),
					},
				],
			})
			const call = paused.ok === "paused" ? paused.calls[0] : undefined
			expect(execute).not.toHaveBeenCalled()
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, call?.tool_use_id ?? "", {
						type: "confirmation",
						allow: true,
						deny_message: "",
					}),
				),
			).toBe("delivered")
			const settled = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))
			expect(settled).toMatchObject({ ok: true, reply: { text: "child saw ran w1" } })
			expect(settled?.ok === true ? settled.tool_events : []).toContainEqual(
				expect.objectContaining({
					type: "tool_result",
					tool_use_id: call?.tool_use_id,
					subagent_id: call?.subagent_id,
				}),
			)
			expect(execute).toHaveBeenCalledTimes(1)
		} finally {
			await backend.close()
		}
	})

	it("aborts the child when the turn is interrupted", async () => {
		let childStarted: () => void = () => undefined
		const started = new Promise<void>((resolve) => {
			childStarted = resolve
		})
		let childSignal: AbortSignal | undefined
		const { backend } = await open(async (model, context, signal) => {
			if (isChild(context)) {
				childSignal = signal
				childStarted()
				return new Promise<AssistantMessage>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				})
			}
			return toolCalls(model, [{ id: "s1", name: SUBAGENT_TOOL_NAME, arguments: { task: "wait" } }])
		})
		try {
			const turn = run(backend, { subagents: { maxConcurrent: 1 } })
			await started
			expect(await Effect.runPromise(abortPiDurableTurn(backend, "turn:1"))).toBe(true)
			expect(await turn).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
			expect(childSignal?.aborted).toBe(true)
			const pi = await backend.pi()
			await pi.waitForIdle(BACKGROUND_CONTEXT)
			expect((await pi.inspect(BACKGROUND_CONTEXT)).tasks).toEqual([])
		} finally {
			await backend.close()
		}
	})

	it("runs a listed agent with its own prompt, model and built-in tools", async () => {
		const seen: Array<{ system: string; model: string; tools: ReadonlyArray<string> }> = []
		const { backend } = await open(async (model, context) => {
			if (isChild(context)) {
				seen.push({
					system: extractSystemText(context),
					model: model.id,
					tools: getCurrentTools(context.messages).map(({ name }) => name),
				})
				return makeAssistantReply(model, null, "reviewed", 1, 1)
			}
			const results = resultTexts(context)
			return results.length === 0
				? toolCalls(model, [
						{
							id: "s1",
							name: SUBAGENT_TOOL_NAME,
							arguments: { task: "review", agent: "reviewer" },
						},
						{ id: "s2", name: SUBAGENT_TOOL_NAME, arguments: { task: "review", agent: "nobody" } },
					])
				: makeAssistantReply(model, null, results.join(" | "), 1, 1)
		})
		try {
			const outcome = await run(backend, {
				subagents: {
					maxConcurrent: 2,
					agents: [
						{
							name: "reviewer",
							description: "Reviews changes.",
							system: "You review.",
							provider: "openai",
							modelId: "gpt-4o",
							builtins: { default: { enabled: false }, tools: { read: { enabled: true } } },
						},
					],
				},
			})
			expect(outcome).toMatchObject({ ok: true })
			const text = outcome.ok === true ? outcome.reply.text : ""
			expect(text).toContain("reviewed")
			expect(text).toContain("There is no agent named nobody. Name one of: reviewer")
			expect(seen).toHaveLength(1)
			expect(seen[0]?.system).toContain("You review.")
			expect(seen[0]?.system).not.toContain("You coordinate.")
			expect(seen[0]?.model).toBe("gpt-4o")
			expect(seen[0]?.tools).toEqual(["read"])
		} finally {
			await backend.close()
		}
	})
})
