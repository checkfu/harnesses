import { MAX_MESSAGE_TEXT_LENGTH } from "../src/Protocol/Limits.ts"
import type { ReadonlyRecord } from "effect/Record"
import { MAX_THINKING_TEXT_LENGTH, ProviderCredentialId } from "../src/Protocol/ProtocolSchemas.ts"
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import { describe, expect, it, vi } from "vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import {
	HarnessRecoveredTurn,
	HarnessTurnOutcome,
	HarnessTurnReply,
} from "../src/Harness/TurnContract.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { PI_HARNESS_SETTINGS } from "../src/Pi/PiContextBudget.ts"
import {
	AbortGrace,
	RestoredHistoryLimit,
	abortPiDurableTurn,
	closeUnsubmittedPiDurableTurn,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import type { PiDurableBackend } from "../src/Pi/PiDurableEngine.ts"
import {
	createCheckfuRegistry,
	isProviderRefusalStopReason,
	isRefusalAssistantMessage,
	mapAssistantMessageToOutcome,
} from "../src/Pi/PiRefusals.ts"
import { ActiveUsage, SettledUsage } from "../src/Pi/PiTurnUsage.ts"
import { makePiHarnessBackend, runPiSessionTurn } from "../src/Pi/Session.ts"
import { createInMemoryPiDurableBackend, storedWrites } from "../src/Testing/PiMemory.ts"
import type { InMemoryPiDurableBackend, InMemoryStorage } from "../src/Testing/PiMemory.ts"
import {
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

it("uses the model catalog's compaction window without per-model overrides", () => {
	expect("modelOverrides" in PI_HARNESS_SETTINGS.compaction).toBe(false)
})

it("rejects invalid token counts on the harness reply wire", () => {
	const reply = {
		thinking: null,
		text: "done",
		input_tokens: 1,
		output_tokens: 2,
		stop_reason: { type: "end_turn" },
	}
	const validReply = Schema.is(HarnessTurnReply)
	expect(validReply(reply)).toBe(true)
	expect(validReply({ ...reply, input_tokens: -1 })).toBe(false)
	expect(validReply({ ...reply, output_tokens: 1.5 })).toBe(false)
})

describe("turn engine", () => {
	const turnRequest = (turn: number, text: string): HarnessTurnRequest => ({
		operationId: `turn:${turn}`,
		unpublishedOperationIds: [],
		turn,
		provider: "openai",
		modelId: "gpt-4o-mini",
		system: null,
		text,
	})

	it("bounds fresh and recovered RPC replies while retaining the full model conversation", async () => {
		const text = "reply".repeat(MAX_MESSAGE_TEXT_LENGTH)
		const thinking = "thought".repeat(MAX_THINKING_TEXT_LENGTH)
		let prior: AssistantMessage | undefined
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				if (extractLastUserText(context) === "follow up") {
					prior = context.messages.find((message) => message.role === "assistant")
					return makeAssistantReply(model, null, "follow-up reply", 4, 1)
				}
				return { ...makeAssistantReply(model, thinking, text, 12, 15), timestamp: 1234 }
			}),
		)
		try {
			const first = await Effect.runPromise(
				runPiDurableTurn(backend, turnRequest(1, "large reply")),
			)
			const recovered = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))
			const decodeFresh = Schema.decodeSync(
				Schema.fromJsonString(Schema.toCodecJson(HarnessTurnOutcome)),
			)
			const decodeRecovery = Schema.decodeSync(
				Schema.fromJsonString(Schema.toCodecJson(HarnessRecoveredTurn)),
			)
			const freshWire = decodeFresh(JSON.stringify(first))
			const recoveredWire = decodeRecovery(JSON.stringify(recovered))
			expect(recoveredWire).toEqual(freshWire)
			expect(freshWire).toMatchObject({
				ok: true,
				reply: {
					text: text.slice(0, MAX_MESSAGE_TEXT_LENGTH),
					thinking: thinking.slice(0, MAX_THINKING_TEXT_LENGTH),
					truncated: true,
					stop_reason: { type: "end_turn" },
					response_started_at: 1234,
					input_tokens: 12,
					output_tokens: 15,
				},
			})
			expect(JSON.stringify(freshWire).length).toBeLessThan(
				MAX_MESSAGE_TEXT_LENGTH + MAX_THINKING_TEXT_LENGTH + 1024,
			)
			await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "follow up")))
			expect(prior?.content.find((block) => block.type === "text")?.text).toBe(text)
			expect(prior?.content.find((block) => block.type === "thinking")?.thinking).toBe(thinking)
		} finally {
			await backend.close()
		}
	})

	it("accounts for blocking compaction and a failed request exactly once across replay", async () => {
		let summaries = 0
		let attempts = 0
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				if (prompt.startsWith("<conversation>")) {
					summaries++
					return makeAssistantReply(model, null, "Summary", 12, 3)
				}
				if (prompt === "First") {
					return makeAssistantReply(model, null, "a".repeat(84_000), 120_000, 1)
				}
				if (prompt === "Second") {
					attempts++
					const failed = makeAssistantReply(model, null, "", 4, 1)
					return {
						...failed,
						usage: { ...failed.usage, cacheRead: 5, cacheWrite: 2 },
						stopReason: "error",
						errorMessage: "503 service unavailable",
					}
				}
				return makeAssistantReply(model, null, "Done", 6, 2)
			}),
		)
		try {
			const first = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))
			expect(first).toMatchObject({ ok: true, reply: { input_tokens: 120_000, output_tokens: 1 } })
			const second = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "Second")))
			expect(summaries).toBe(1)
			expect(attempts).toBe(1)
			expect(second).toMatchObject({
				ok: false,
				error: {
					error_type: "model_request_failed_error",
					model_usage: {
						input_tokens: 16,
						output_tokens: 4,
						cache_read_input_tokens: 5,
						cache_creation_input_tokens: 2,
						cache_creation: {
							ephemeral_5m_input_tokens: 2,
							ephemeral_1h_input_tokens: 0,
						},
					},
				},
			})
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(3, "Third"))),
			).toMatchObject({
				ok: true,
				reply: { input_tokens: 6, output_tokens: 2 },
			})
			expect(await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "Second")))).toEqual(
				second,
			)
			expect(await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))).toEqual(
				first,
			)
			expect(attempts).toBe(1)
			expect(summaries).toBe(1)
		} finally {
			await backend.close()
		}
	})

	it("reports provider context overflow without sending a summary or a replacement request", async () => {
		const requests: Array<string> = []
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				requests.push(prompt)
				if (prompt === "Does this fit?" && requests.length === 3) {
					return {
						...makeAssistantReply(model, null, "", 0, 0),
						stopReason: "error",
						errorMessage: "400 Your input exceeds the context window of this model",
					}
				}
				return makeAssistantReply(model, null, "previous detail ".repeat(4500), 40_000, 10_000)
			}),
		)
		try {
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First"))),
			).toMatchObject({ ok: true })
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "Second"))),
			).toMatchObject({ ok: true })
			const result = await Effect.runPromise(
				runPiDurableTurn(backend, turnRequest(3, "Does this fit?")),
			)
			expect(requests).toEqual(["First", "Second", "Does this fit?"])
			expect(result).toMatchObject({
				ok: false,
				error: { message: expect.stringContaining("exceeds the context window") },
			})
		} finally {
			await backend.close()
		}
	})

	it("compacts before sending a substantial request-only system context", async () => {
		const mounted = "Current mounts are available under /mnt/session/uploads. ".repeat(500)
		let summaries = 0
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				if (prompt.startsWith("<conversation>")) {
					summaries++
					expect(prompt).not.toContain("/mnt/session/uploads")
					return makeAssistantReply(model, null, "Summary", 12, 3)
				}
				if (prompt === "First") {
					return makeAssistantReply(model, null, "a".repeat(84_000), 110_800, 1)
				}
				expect(extractSystemText(context)).toContain(mounted)
				return makeAssistantReply(model, null, "Done", 6, 2)
			}),
		)
		try {
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First"))),
			).toMatchObject({ ok: true })
			expect(summaries).toBe(0)
			const second = { ...turnRequest(2, "Second"), systemContext: mounted }
			expect(await Effect.runPromise(runPiDurableTurn(backend, second))).toMatchObject({ ok: true })
			expect(summaries).toBe(1)
		} finally {
			await backend.close()
		}
	})

	it("tracks disjoint prompt-cache read, 5m write, and 1h write tokens across turns", async () => {
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				if (prompt === "First") {
					const reply = makeAssistantReply(model, null, "Cached write", 100, 40)
					return {
						...reply,
						usage: {
							...reply.usage,
							cacheRead: 250,
							cacheWrite: 80,
							cacheWrite1h: 30,
							totalTokens: 470,
						},
					}
				}
				const reply = makeAssistantReply(model, null, "Cached hit", 15, 25)
				return {
					...reply,
					usage: {
						...reply.usage,
						cacheRead: 500,
						cacheWrite: 0,
						totalTokens: 540,
					},
				}
			}),
		)
		try {
			const first = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))
			expect(first).toMatchObject({
				ok: true,
				reply: {
					input_tokens: 100,
					output_tokens: 40,
					cache_read_input_tokens: 250,
					cache_creation_input_tokens: 80,
					cache_creation: {
						ephemeral_5m_input_tokens: 50,
						ephemeral_1h_input_tokens: 30,
					},
				},
			})
			const second = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "Second")))
			expect(second).toMatchObject({
				ok: true,
				reply: {
					input_tokens: 15,
					output_tokens: 25,
					cache_read_input_tokens: 500,
				},
			})
			if (second.ok === true) {
				expect(second.reply.cache_creation_input_tokens).toBeUndefined()
				expect(second.reply.cache_creation).toBeUndefined()
			}
			expect(await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))).toEqual(
				first,
			)
		} finally {
			await backend.close()
		}
	})

	it("drops an interrupted turn's tool rounds from the context of the turns that follow", async () => {
		const contexts: Array<TranscriptContext> = []
		const conversationRoles = (context: TranscriptContext | undefined) =>
			context?.messages.map((message) => message.role).filter((role) => role !== "system")
		let markToolRan: () => void = () => undefined
		const toolRan = new Promise<void>((resolve) => {
			markToolRan = resolve
		})
		const registry = createCheckfuRegistry()
		registry.install({
			name: "probe",
			tools: [
				{
					name: "probe",
					description: "Probe.",
					parameters: { type: "object", properties: {} },
					replay: "safe",
					execute: () => Promise.resolve({ output: [{ type: "text", text: "probed" }] }),
				},
			],
		})
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context, signal) => {
				contexts.push(context)
				if (extractLastUserText(context) !== "use the tool") {
					return makeAssistantReply(model, null, "fresh start", 3, 2)
				}
				if (contexts.length === 1) {
					return {
						...makeAssistantReply(model, null, "", 3, 2),
						content: [{ type: "toolCall", id: "call-1", name: "probe", arguments: {} }],
						stopReason: "toolUse",
					}
				}
				markToolRan()
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" }
			}),
			1,
			registry,
		)
		try {
			const running = Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "use the tool")))
			await toolRan
			expect(conversationRoles(contexts[1])).toEqual(["user", "assistant", "toolResult"])
			await Effect.runPromise(backend.abort("turn:1"))
			expect(await running).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })

			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "start over"))),
			).toMatchObject({ ok: true, reply: { text: "fresh start" } })
			expect(conversationRoles(contexts[2])).toEqual(["user"])
		} finally {
			await backend.close()
		}
	})

	const contextAfterInterruptedCompaction = async (restoredLimit?: number) => {
		const run = <A, E>(effect: Effect.Effect<A, E>) =>
			Effect.runPromise(
				restoredLimit === undefined
					? effect
					: Effect.provideService(effect, RestoredHistoryLimit, restoredLimit),
			)
		const contexts: Array<TranscriptContext> = []
		const texts = (context: TranscriptContext | undefined) =>
			JSON.stringify(context?.messages ?? [])
		let markSecondCall: () => void = () => undefined
		const secondCall = new Promise<void>((resolve) => {
			markSecondCall = resolve
		})
		const registry = createCheckfuRegistry()
		registry.install({
			name: "probe",
			tools: [
				{
					name: "probe",
					description: "Probe.",
					parameters: { type: "object", properties: {} },
					replay: "safe",
					execute: () => Promise.resolve({ output: [{ type: "text", text: "b".repeat(84_000) }] }),
				},
			],
		})
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context, signal) => {
				const prompt = extractLastUserText(context)
				if (prompt.startsWith("<conversation>")) {
					return makeAssistantReply(model, null, "SUMMARY-OF-UNPUBLISHED-WORK", 12, 3)
				}
				contexts.push(context)
				if (prompt.startsWith("History ")) {
					return makeAssistantReply(
						model,
						null,
						`FACT-${prompt.slice(8)} ${"a".repeat(84_000)}`,
						3,
						1,
					)
				}
				if (prompt !== "use the tool") {
					return makeAssistantReply(model, null, "fresh start", 3, 2)
				}
				if (!context.messages.some((message) => message.role === "toolResult")) {
					return {
						...makeAssistantReply(model, null, "", 120_000, 2),
						content: [{ type: "toolCall", id: "call-1", name: "probe", arguments: {} }],
						stopReason: "toolUse",
					}
				}
				markSecondCall()
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" }
			}),
			1,
			registry,
		)
		try {
			for (const turn of [1, 2, 3]) {
				await run(runPiDurableTurn(backend, turnRequest(turn, `History ${turn}`)))
			}
			const running = run(runPiDurableTurn(backend, turnRequest(4, "use the tool")))
			await secondCall
			expect(texts(contexts.at(-1))).toContain("SUMMARY-OF-UNPUBLISHED-WORK")
			await run(backend.abort("turn:4"))
			expect(await running).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })

			expect(await run(runPiDurableTurn(backend, turnRequest(5, "start over")))).toMatchObject({
				ok: true,
				reply: { text: "fresh start" },
			})
			return contexts.at(-1)
		} finally {
			await backend.close()
		}
	}

	it("puts back the history a compaction dropped when the turn that compacted is interrupted", async () => {
		const context = await contextAfterInterruptedCompaction()
		const text = JSON.stringify(context?.messages ?? [])
		expect(text).not.toContain("SUMMARY-OF-UNPUBLISHED-WORK")
		expect(text).not.toContain("use the tool")
		expect(text).not.toContain("b".repeat(100))
		expect(context?.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
		])
		for (const turn of [1, 2, 3]) {
			expect(text).toContain(`"History ${turn}"`)
			expect(text).toContain(`FACT-${turn} aaa`)
		}
	})

	it("puts back only the newest turns that fit, and never the summary of an interrupted turn", async () => {
		const some = JSON.stringify((await contextAfterInterruptedCompaction(100_000))?.messages ?? [])
		expect(some).not.toContain("SUMMARY-OF-UNPUBLISHED-WORK")
		expect(some).not.toContain("b".repeat(100))
		expect(some).toContain("Earlier messages of this conversation are no longer available")
		expect(some).not.toContain("FACT-1 aaa")
		expect(some).toContain("FACT-2 aaa")
		expect(some).toContain("FACT-3 aaa")

		const none = JSON.stringify((await contextAfterInterruptedCompaction(50_000))?.messages ?? [])
		expect(none).not.toContain("SUMMARY-OF-UNPUBLISHED-WORK")
		expect(none).toContain("Earlier messages of this conversation are no longer available")
		expect(none).not.toContain("FACT-2 aaa")
		expect(none).toContain("FACT-3 aaa")
	})

	it("cleans up an unanswered turn after a dropped connection before admitting the successor", async () => {
		const textOf = (message: TranscriptContext["messages"][number]) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")

		let releaseFailed: () => void = () => undefined
		const failedGate = new Promise<void>((resolve) => {
			releaseFailed = resolve
		})
		let markFailedStarted: () => void = () => undefined
		const failedStarted = new Promise<void>((resolve) => {
			markFailedStarted = resolve
		})
		const failedContexts: Array<ReadonlyArray<string>> = []
		const failedBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const last = extractLastUserText(context)
				failedContexts.push(
					context.messages
						.filter((m) => m.role === "user" || m.role === "assistant")
						.map((m) => `${m.role}:${textOf(m)}`),
				)
				if (last === "doomed-turn-1") {
					markFailedStarted()
					await failedGate
					return {
						...makeAssistantReply(model, null, "", 7, 1),
						stopReason: "error" as const,
						errorMessage: "400 invalid_request",
					}
				}
				return makeAssistantReply(model, null, `re: ${last}`, 4, 2)
			}),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const dropped = yield* Effect.forkChild(
						runPiDurableTurn(failedBackend, turnRequest(1, "doomed-turn-1")),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => failedStarted)
					yield* Fiber.interrupt(dropped)
					expect(Exit.isFailure(yield* Fiber.await(dropped))).toBe(true)

					const successor = yield* Effect.forkChild(
						runPiDurableTurn(failedBackend, turnRequest(2, "clean-turn-2")),
						{ startImmediately: true },
					)
					releaseFailed()
					expect(yield* Fiber.join(successor)).toMatchObject({
						ok: true,
						reply: { text: "re: clean-turn-2", input_tokens: 4, output_tokens: 2 },
					})
					expect(failedContexts.at(-1)).toEqual(["user:clean-turn-2"])

					expect(
						yield* runPiDurableTurn(failedBackend, turnRequest(1, "doomed-turn-1")),
					).toMatchObject({
						ok: false,
						error: {
							error_type: "model_request_failed_error",
							model_usage: { input_tokens: 7, output_tokens: 1 },
						},
					})
				}),
			)
		} finally {
			await failedBackend.close()
		}

		let markAbortStarted: () => void = () => undefined
		const abortStarted = new Promise<void>((resolve) => {
			markAbortStarted = resolve
		})
		const abortContexts: Array<ReadonlyArray<string>> = []
		const abortedBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context, signal) => {
				const last = extractLastUserText(context)
				abortContexts.push(
					context.messages
						.filter((m) => m.role === "user" || m.role === "assistant")
						.map((m) => `${m.role}:${textOf(m)}`),
				)
				if (last === "aborted-after-drop") {
					markAbortStarted()
					await new Promise<void>((resolve) => {
						if (signal?.aborted) {
							resolve()
							return
						}
						signal?.addEventListener("abort", () => resolve(), { once: true })
					})
					return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
				}
				return makeAssistantReply(model, null, `re: ${last}`, 3, 2)
			}),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const dropped = yield* Effect.forkChild(
						runPiDurableTurn(abortedBackend, turnRequest(1, "aborted-after-drop")),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => abortStarted)
					yield* Fiber.interrupt(dropped)
					expect(Exit.isFailure(yield* Fiber.await(dropped))).toBe(true)

					const successor = yield* Effect.forkChild(
						runPiDurableTurn(abortedBackend, turnRequest(2, "successor-after-abort")),
						{ startImmediately: true },
					)
					yield* abortedBackend.abort("turn:1")
					expect(yield* Fiber.join(successor)).toMatchObject({
						ok: true,
						reply: { text: "re: successor-after-abort", input_tokens: 3, output_tokens: 2 },
					})
					expect(abortContexts.at(-1)).toEqual(["user:successor-after-abort"])
				}),
			)
		} finally {
			await abortedBackend.close()
		}
	})

	it("matches only provider-specific, case-sensitive confirmed refusal stop reasons", () => {
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "refusal")).toBe(true)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "sensitive")).toBe(true)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "content_filter")).toBe(
			false,
		)
		expect(
			isProviderRefusalStopReason("anthropic-messages", "anthropic", "incomplete.content_filter"),
		).toBe(false)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "REFUSAL")).toBe(false)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "Sensitive")).toBe(false)

		expect(isProviderRefusalStopReason("openai-responses", "openai", "refusal")).toBe(true)
		expect(
			isProviderRefusalStopReason("openai-responses", "openai", "incomplete.content_filter"),
		).toBe(true)
		expect(isProviderRefusalStopReason("openai-responses", "openai", "content_filter")).toBe(false)
		expect(isProviderRefusalStopReason("openai-responses", "openai", "sensitive")).toBe(false)
		expect(isProviderRefusalStopReason("openai-responses", "openai", "REFUSAL")).toBe(false)
		expect(
			isProviderRefusalStopReason("openai-responses", "openai", "INCOMPLETE.CONTENT_FILTER"),
		).toBe(false)

		const baseUsage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}
		const unconfirmedAnthropic: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: baseUsage,
			stopReason: "error",
			rawStopReason: "content_filter",
			errorMessage: "Unhandled stop reason: content_filter",
			timestamp: 0,
		}
		expect(isRefusalAssistantMessage(unconfirmedAnthropic)).toBe(false)
		expect(
			mapAssistantMessageToOutcome(unconfirmedAnthropic, { input_tokens: 1, output_tokens: 1 }),
		).toMatchObject({
			ok: false,
			error: {
				error_type: "model_request_failed_error",
				message: "Anthropic request failed: Unhandled stop reason: content_filter",
			},
		})
	})

	it("keeps withLock mutually exclusive even when the lock holder fiber is interrupted mid-critical-section", async () => {
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "unused", 1, 1)),
		)
		let markEntered!: () => void
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve
		})
		let releaseCritical!: () => void
		const holdCritical = new Promise<void>((resolve) => {
			releaseCritical = resolve
		})
		const events: Array<string> = []
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					try {
						const holder = yield* Effect.forkChild(
							backend.withLock(
								Effect.promise(async () => {
									events.push("holder:start")
									markEntered()
									await holdCritical
									events.push("holder:end")
								}),
							),
							{ startImmediately: true },
						)
						yield* Effect.promise(() => entered)

						const interrupting = yield* Effect.forkChild(Fiber.interrupt(holder), {
							startImmediately: true,
						})
						const waiter = yield* Effect.forkChild(
							backend.withLock(
								Effect.sync(() => {
									events.push("waiter:enter")
								}),
							),
							{ startImmediately: true },
						)
						yield* Effect.sleep("15 millis")
						expect(events).toEqual(["holder:start"])

						releaseCritical()
						yield* Fiber.join(interrupting)
						yield* Fiber.join(waiter)
						expect(events).toEqual(["holder:start", "holder:end", "waiter:enter"])
					} finally {
						releaseCritical()
					}
				}),
			)
		} finally {
			releaseCritical()
			await backend.close()
		}
	})

	it("returns a submitted turn's reply, and stops a cancelled one, when the provider key has since gone", async () => {
		let keyed = true
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "Saved", 1, 1)),
			1,
			undefined,
			() => keyed,
		)
		const turn = (number: number): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text: "hello",
		})
		try {
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1)))).toMatchObject({
				ok: true,
			})
			await Effect.runPromise(backend.abort("turn:2"))
			keyed = false
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1)))).toMatchObject({
				ok: true,
				reply: { text: "Saved" },
			})
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(2)))).toMatchObject({
				ok: false,
				error: { _tag: "TurnInterrupted" },
			})
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(3)))).toMatchObject({
				ok: false,
				error: { error_type: "missing_api_key_error" },
			})
		} finally {
			await backend.close()
		}
	})

	it("keeps a queued abort alive when interrupted while submit holds the permit", async () => {
		const cancelled = new Set<string>()
		const harnessAborts: Array<string> = []
		const harnessBackend = makePiHarnessBackend(
			{
				pi: async () => ({
					commit: async <T>(
						change: (tx: {
							submissionByRequest: (conversation: string, operationId: string) => undefined
						}) => T,
					): Promise<T> =>
						change({
							submissionByRequest: (_conversation, operationId) => {
								harnessAborts.push(operationId)
								return undefined
							},
						}),
				}),
			} as unknown as Parameters<typeof makePiHarnessBackend>[0],
			{
				markCancelled: (operationId: string) => {
					cancelled.add(operationId)
				},
				isCancelled: (operationId: string) => cancelled.has(operationId),
			} as unknown as Parameters<typeof makePiHarnessBackend>[1],
			() => undefined,
			() => Promise.resolve(true),
			() => ({ ok: false, missing: ["OPENAI_API_KEY"], message: "Missing provider key" }),
		)
		let markSubmitHeld!: () => void
		const submitHeld = new Promise<void>((resolve) => {
			markSubmitHeld = resolve
		})
		let releaseSubmitHold!: () => void
		const holdSubmit = new Promise<void>((resolve) => {
			releaseSubmitHold = resolve
		})
		await Effect.runPromise(
			Effect.gen(function* () {
				try {
					const holder = yield* Effect.forkChild(
						harnessBackend.withLock(
							Effect.promise(async () => {
								markSubmitHeld()
								await holdSubmit
							}),
						),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => submitHeld)

					const abortFiber = yield* Effect.forkChild(harnessBackend.abort("turn:1"), {
						startImmediately: true,
					})
					expect(harnessBackend.isCancelled("turn:1")).toBe(true)
					expect(harnessAborts).toEqual([])

					const interrupting = yield* Effect.forkChild(Fiber.interrupt(abortFiber), {
						startImmediately: true,
					})
					yield* Effect.sleep("15 millis")
					expect(harnessAborts).toEqual([])

					releaseSubmitHold()
					yield* Fiber.join(holder)
					yield* Fiber.join(interrupting)
					expect(harnessAborts).toEqual(["turn:1"])
				} finally {
					releaseSubmitHold()
				}
			}),
		)

		let markEnteredSubmit!: () => void
		const enteredSubmit = new Promise<void>((resolve) => {
			markEnteredSubmit = resolve
		})
		let releaseSubmit!: () => void
		const submitGate = new Promise<void>((resolve) => {
			releaseSubmit = resolve
		})
		const rawBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, _context, signal) => {
				await new Promise<void>((resolve) => {
					if (signal?.aborted) {
						resolve()
						return
					}
					const timer = setTimeout(resolve, 150)
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer)
							resolve()
						},
						{ once: true },
					)
				})
				if (signal?.aborted) {
					return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
				}
				return makeAssistantReply(model, null, "should have been aborted", 5, 3)
			}),
		)
		const backend: PiDurableBackend = {
			...rawBackend,
			submit: async (text, operationId) => {
				markEnteredSubmit()
				await submitGate
				return rawBackend.submit(text, operationId)
			},
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					try {
						const turnFiber = yield* Effect.forkChild(
							runPiDurableTurn(backend, {
								operationId: "turn:1",
								unpublishedOperationIds: [],
								turn: 1,
								provider: "openai",
								modelId: "gpt-4o-mini",
								system: null,
								text: "abort while submit holds permit",
							}),
							{ startImmediately: true },
						)
						yield* Effect.promise(() => enteredSubmit)

						const abortFiber = yield* Effect.forkChild(backend.abort("turn:1"), {
							startImmediately: true,
						})
						expect(backend.isCancelled("turn:1")).toBe(true)

						const interrupting = yield* Effect.forkChild(Fiber.interrupt(abortFiber), {
							startImmediately: true,
						})
						yield* Effect.sleep("15 millis")

						releaseSubmit()
						yield* Fiber.join(interrupting)

						const outcome = yield* Fiber.join(turnFiber)
						expect(outcome).toMatchObject({
							ok: false,
							error: { _tag: "TurnInterrupted" },
						})
						const recovered = yield* recoverPiDurableTurn(backend, "turn:1")
						expect(recovered).toMatchObject({
							ok: false,
							error: { _tag: "TurnInterrupted" },
						})
					} finally {
						releaseSubmit()
					}
				}),
			)
		} finally {
			releaseSubmit()
			await rawBackend.close()
		}
	})

	it("resets a session object whose stuck turn ignores abort, and runs the next turn once it reopens", async () => {
		const prompts: Array<string> = []
		const models = makeScriptedPiModels((model, context) => {
			const prompt = extractLastUserText(context)
			prompts.push(prompt)
			return prompt === "hang"
				? new Promise<AssistantMessage>(() => {})
				: Promise.resolve(makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1))
		})
		let resets = 0
		let object: InMemoryPiDurableBackend
		const open = (storage?: InMemoryStorage): Promise<InMemoryPiDurableBackend> =>
			createInMemoryPiDurableBackend(models, 1, undefined, undefined, {
				...(storage === undefined ? {} : { storage }),
				reset: Effect.andThen(
					Effect.promise(async () => {
						resets += 1
						object = await open(object.storage)
					}),
					Effect.die(new Error("The Pi session object was reset")),
				),
			})
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const runNext = () =>
			Effect.runPromiseExit(
				runPiDurableTurn(object, turn(2, "next")).pipe(
					Effect.provideService(AbortGrace, "30 millis"),
				),
			)

		object = await open()
		void Effect.runPromiseExit(runPiDurableTurn(object, turn(1, "hang")))
		while (prompts.length === 0) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 5)
			})
		}

		expect(Exit.isFailure(await runNext())).toBe(true)
		expect(resets).toBe(1)

		const next = await runNext()
		expect(Exit.isSuccess(next) && next.value).toMatchObject({
			ok: true,
			reply: { text: "Echo: next" },
		})
		expect(resets).toBe(1)
		expect(prompts).toEqual(["hang", "next"])
		expect(await Effect.runPromise(recoverPiDurableTurn(object, "turn:1"))).toMatchObject({
			ok: false,
			error: { _tag: "TurnInterrupted" },
		})
	}, 20_000)

	it("replays a completed turn after its model credential is revoked", async () => {
		const prompts: Array<string> = []
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				return makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1)
			}),
		)
		let active = true
		const backend = { ...inner, hasModelCredential: async () => active }
		const first: HarnessTurnRequest = {
			operationId: "turn:1",
			turn: 1,
			unpublishedOperationIds: [],
			provider: "openai",
			modelId: "gpt-4o-mini",
			modelCredentialId: ProviderCredentialId.make("pcrd_00000000000000000000000000000001"),
			system: null,
			text: "Prepare a reading list.",
		}
		try {
			const completed = await Effect.runPromise(runPiDurableTurn(backend, first))
			expect(completed).toMatchObject({
				ok: true,
				reply: { text: "Echo: Prepare a reading list." },
			})
			active = false
			expect(await Effect.runPromise(runPiDurableTurn(backend, first))).toEqual(completed)
			const next = { ...first, operationId: "turn:2", turn: 2, text: "Add one more item." }
			expect(await Effect.runPromise(runPiDurableTurn(backend, next))).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "model_credential_unavailable" },
			})
			expect(prompts).toEqual([first.text])
		} finally {
			await inner.close()
		}
	})

	it("honors interruption while it checks an unavailable model credential", async () => {
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async () => {
				throw new Error("Unexpected model request.")
			}),
		)
		const checking = Promise.withResolvers<void>()
		const available = Promise.withResolvers<boolean>()
		let cancelled = false
		const backend = {
			...inner,
			isCancelled: () => cancelled,
			hasModelCredential: () => {
				checking.resolve()
				return available.promise
			},
		}
		try {
			const result = Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					turn: 1,
					unpublishedOperationIds: [],
					provider: "openai",
					modelId: "gpt-4o-mini",
					modelCredentialId: ProviderCredentialId.make("pcrd_00000000000000000000000000000001"),
					system: null,
					text: "Prepare a reading list.",
				}),
			)
			await checking.promise
			cancelled = true
			available.resolve(false)
			expect(await result).toEqual({ ok: false, error: { _tag: "TurnInterrupted" } })
		} finally {
			available.resolve(false)
			await inner.close()
		}
	})

	it("settles admitted usage when a credential is revoked during discovery", async () => {
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async () => {
				throw new Error("Unexpected model request.")
			}),
		)
		const operationId = "turn:1"
		let available = true
		const backend = {
			...inner,
			hasModelCredential: async () => available,
			publishMcp: async () => true,
			discoverMcp: async () => {
				const pi = await inner.pi()
				expect((await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT))?.operation).toBe(operationId)
				available = false
			},
		}
		try {
			const result = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId,
					turn: 1,
					unpublishedOperationIds: [],
					provider: "openai",
					modelId: "gpt-4o-mini",
					modelCredentialId: ProviderCredentialId.make("pcrd_00000000000000000000000000000001"),
					system: null,
					text: "Prepare a reading list.",
				}),
			)
			expect(result).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "model_credential_unavailable" },
			})
			const pi = await inner.pi()
			expect((await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT))?.operation).toBeNull()
			expect(await pi.snapshot(SettledUsage, operationId, BACKGROUND_CONTEXT)).toEqual({
				input_tokens: 0,
				output_tokens: 0,
			})
		} finally {
			await inner.close()
		}
	})

	it("refuses older turns and different operation IDs for one turn while it is running", async () => {
		const prompts: Array<string> = []
		let releaseSecond: () => void = () => undefined
		const secondHeld = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "second") {
					await secondHeld
				}
				return makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1)
			}),
		)
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const interrupted = { ok: false, error: { _tag: "TurnInterrupted" } }
		try {
			const second = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second")))
			while (prompts.length === 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
			const alternate = { ...turn(2, "other attempt"), operationId: "alternate-same-turn" }
			expect(await Effect.runPromise(runPiDurableTurn(backend, alternate))).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "turn_operation_conflict", terminal: true },
			})
			expect(
				await Effect.runPromise(recoverPiDurableTurn(backend, alternate.operationId)),
			).toBeNull()
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1, "late")))).toMatchObject(
				interrupted,
			)
			expect(backend.isCancelled("turn:2")).toBe(false)
			releaseSecond()
			expect(await second).toMatchObject({ ok: true, reply: { text: "Echo: second" } })

			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1, "late")))).toMatchObject(
				interrupted,
			)
			expect(prompts).toEqual(["second"])
		} finally {
			releaseSecond()
			await backend.close()
		}
	})

	it("publishes what a turn brings for MCP only once it is the admitted turn, and lists tools outside admission", async () => {
		const prompts: Array<string> = []
		let releaseSecond: () => void = () => undefined
		const secondHeld = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "second") {
					await secondHeld
				}
				return makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1)
			}),
		)
		const published: Array<number> = []
		const discovered: Array<number> = []
		let locked = false
		let listedUnderLock = false
		const backend: PiDurableBackend = {
			...inner,
			withLock: (effect) =>
				inner.withLock(
					Effect.acquireUseRelease(
						Effect.sync(() => {
							locked = true
						}),
						() => effect,
						() =>
							Effect.sync(() => {
								locked = false
							}),
					),
				),
			publishMcp: async (request) => {
				published.push(request.turn)
				return !discovered.includes(request.turn)
			},
			discoverMcp: async (request) => {
				listedUnderLock ||= locked
				discovered.push(request.turn)
			},
		}
		const turn = (number: number, text: string, allowed: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
			mcp: {
				servers: [],
				networking: {
					type: "limited",
					allow_mcp_servers: false,
					allow_package_managers: false,
					allowed_hosts: [allowed],
				},
			},
		})
		try {
			const second = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second", "new.example")))
			while (prompts.length === 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
			expect(published).toEqual([2, 2])
			expect(discovered).toEqual([2])
			expect(listedUnderLock).toBe(false)

			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turn(1, "late", "old.example"))),
			).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
			const again = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second", "old.example")))
			releaseSecond()
			expect(await second).toMatchObject({ ok: true, reply: { text: "Echo: second" } })
			expect(await again).toMatchObject({ ok: true, reply: { text: "Echo: second" } })
			expect(published).toEqual([2, 2])
			expect(discovered).toEqual([2])
			expect(prompts).toEqual(["second"])
		} finally {
			releaseSecond()
			await inner.close()
		}
	})

	it("stops listing MCP tools when the turn is cancelled, and does not start the turn", async () => {
		const cancelled = new Set<string>()
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "never", 1, 1)),
		)
		const harnessBackend = makePiHarnessBackend(
			{ pi: () => inner.pi() } as unknown as Parameters<typeof makePiHarnessBackend>[0],
			{
				markCancelled: (operationId: string) => {
					cancelled.add(operationId)
				},
				isCancelled: (operationId: string) => cancelled.has(operationId),
			} as unknown as Parameters<typeof makePiHarnessBackend>[1],
			() => undefined,
			() => Promise.resolve(true),
			() => ({ ok: true }),
		)
		let listing: () => void = () => undefined
		const started = new Promise<void>((resolve) => {
			listing = resolve
		})
		let stopped = false
		const backend: PiDurableBackend = {
			...inner,
			isCancelled: harnessBackend.isCancelled,
			abort: harnessBackend.abort,
			untilCancelled: harnessBackend.untilCancelled!,
			publishMcp: () => Promise.resolve(true),
			discoverMcp: (_request, signal) =>
				new Promise<void>((resolve) => {
					listing()
					signal.addEventListener("abort", () => {
						stopped = true
						resolve()
					})
				}),
		}
		try {
			const running = Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "cancel me",
					mcp: { servers: [], networking: null },
				}),
			)
			await started
			await Effect.runPromise(backend.abort("turn:1"))
			expect(await running).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
			expect(stopped).toBe(true)
			expect(
				await inner.storage.submissionByRequest(ROOT_CONVERSATION_ID, "turn:1", BACKGROUND_CONTEXT),
			).toBeUndefined()
		} finally {
			await inner.close()
		}
	})

	it("retains ownership of operation IDs for one turn after settlement and reopening", async () => {
		const prompts: Array<string> = []
		const models = makeScriptedPiModels(async (model, context) => {
			const text = extractLastUserText(context)
			prompts.push(text)
			return makeAssistantReply(model, null, `Echo ${text}`, 1, 1)
		})
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const first = await createInMemoryPiDurableBackend(models)
		const runBinding = (request: HarnessTurnRequest) =>
			Effect.runPromise(runPiSessionTurn(request, first))
		for (const number of [-1, 0, 1.5]) {
			expect(await runBinding(turn(number, "invalid"))).toMatchObject({
				ok: false,
				error: { error_type: "invalid_turn", terminal: true },
			})
		}
		expect(await runBinding({ ...turn(1, "wrong harness"), harness: "deepseek" })).toMatchObject({
			ok: false,
			error: { error_type: "harness_mismatch" },
		})
		expect(prompts).toEqual([])
		const owner = await runBinding(turn(1, "before"))
		expect(owner).toMatchObject({
			ok: true,
			reply: { text: "Echo before", input_tokens: 1, output_tokens: 1 },
		})
		const alternative = { ...turn(1, "alternate"), operationId: "alternate:1" }
		const conflict = {
			ok: false,
			error: { _tag: "TurnFailed", error_type: "turn_operation_conflict", terminal: true },
		}
		expect(await Effect.runPromise(abortPiDurableTurn(first, "turn:1"))).toBe(true)
		expect(first.isCancelled("turn:1")).toBe(true)
		expect(await runBinding(turn(1, "retry"))).toEqual(owner)
		expect(await runBinding(alternative)).toMatchObject(conflict)
		expect(await runBinding({ ...turn(1, "wrong number"), turn: 2 })).toMatchObject(conflict)
		first.retire()
		const second = await createInMemoryPiDurableBackend(models, 1, undefined, undefined, {
			storage: first.storage,
		})
		try {
			await expect(first.submit("late", "turn:9")).rejects.toThrow()
			await expect(first.wait("turn:1")).rejects.toThrow("This session object was reset")
			expect(() => first.isCancelled("turn:1")).toThrow("This session object was reset")
			const stored = (operationId: string) =>
				second.storage.submissionByRequest(ROOT_CONVERSATION_ID, operationId, BACKGROUND_CONTEXT)
			expect(await stored("turn:1")).toBeDefined()
			expect(await stored("turn:9")).toBeUndefined()
			expect(await Effect.runPromise(runPiDurableTurn(second, alternative))).toMatchObject(conflict)
			expect(await stored(alternative.operationId)).toBeUndefined()
			expect(await Effect.runPromise(recoverPiDurableTurn(second, "turn:1"))).toEqual(owner)
			expect(
				await Effect.runPromise(runPiDurableTurn(second, { ...turn(1, "wrong number"), turn: 2 })),
			).toMatchObject(conflict)
			expect(await Effect.runPromise(runPiDurableTurn(second, turn(2, "after")))).toMatchObject({
				ok: true,
				reply: { text: "Echo after" },
			})
			expect(prompts).toEqual(["before", "after"])
		} finally {
			await second.close()
		}
	})

	it("closes only a turn without a durable Pi submission", async () => {
		const raw = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "Accepted", 1, 1)),
		)
		const cancelled = new Set<string>()
		const entered: Array<{ turn: number; operationId: string }> = []
		const backend = {
			...raw,
			enterWorkspace: (turn: number, operationId: string) => {
				entered.push({ turn, operationId })
				return raw.enterWorkspace(turn, operationId)
			},
			isCancelled: (operationId: string) =>
				cancelled.has(operationId) || raw.isCancelled(operationId),
		}
		const close = (operationId: string) =>
			Effect.runPromise(
				closeUnsubmittedPiDurableTurn(backend, operationId, (id) => {
					cancelled.add(id)
				}),
			)
		const run = (turn: number, operationId: string) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId,
					unpublishedOperationIds: [],
					turn,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello",
				}),
			)
		try {
			expect(await close("turn:1")).toBe(true)
			expect(await run(1, "turn:1")).toMatchObject({
				ok: false,
				error: { _tag: "TurnInterrupted" },
			})
			const acceptedId = "retry:scheduled-operation"
			expect(await run(2, acceptedId)).toMatchObject({ ok: true })
			expect(await close(acceptedId)).toBe(false)
			expect(await run(2, acceptedId)).toMatchObject({ ok: true })
			expect(entered).toEqual([{ turn: 2, operationId: acceptedId }])
			expect(cancelled).toEqual(new Set(["turn:1"]))
		} finally {
			await raw.close()
		}
	})

	it("synchronizes recoverPiDurableTurn with an in-progress admission before submit", async () => {
		let markEnteredEnsureRoot!: () => void
		const enteredEnsureRoot = new Promise<void>((resolve) => {
			markEnteredEnsureRoot = resolve
		})
		let releaseLockStep!: () => void
		const holdLockStep = new Promise<void>((resolve) => {
			releaseLockStep = resolve
		})

		const rawBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) =>
				makeAssistantReply(model, null, "Committed after disconnect", 8, 4),
			),
		)
		const backend = {
			...rawBackend,
			ensureRoot: async (agent: Parameters<typeof rawBackend.ensureRoot>[0]) => {
				markEnteredEnsureRoot()
				await holdLockStep
				return rawBackend.ensureRoot(agent)
			},
		}

		try {
			const originalTurn = Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello",
				}),
			)
			await enteredEnsureRoot

			let recoverySettled = false
			const recovery = Effect.runPromise(recoverPiDurableTurn(backend, "turn:1")).then(
				(outcome) => {
					recoverySettled = true
					return outcome
				},
			)
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 15)
			})
			expect(recoverySettled).toBe(false)

			releaseLockStep()
			const [originalResult, recoveredResult] = await Promise.all([originalTurn, recovery])
			expect(originalResult).toMatchObject({ ok: true })
			expect(recoveredResult).not.toBeNull()
			expect(recoveredResult?.ok === true ? recoveredResult.reply.text : null).toBe(
				"Committed after disconnect",
			)
		} finally {
			releaseLockStep()
			await rawBackend.close()
		}
	})

	it("resets a stuck session object even when the caller stops waiting for the abort", async () => {
		const real = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "unused", 1, 1)),
		)
		let resets = 0
		const stuck: PiDurableBackend = {
			...real,
			abort: () => Effect.never,
			reset: Effect.andThen(
				Effect.sync(() => {
					resets += 1
				}),
				Effect.never,
			),
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const waiting = yield* Effect.forkChild(abortPiDurableTurn(stuck, "turn:1"))
					yield* Effect.sleep("5 millis")
					yield* Fiber.interrupt(waiting)
					yield* Effect.sleep("100 millis")
				}).pipe(Effect.provideService(AbortGrace, "20 millis")),
			)
			expect(resets).toBe(1)
		} finally {
			await real.close()
		}
	})

	it("keeps every turn the session did not publish out of the next turn's context, even after Pi answered it", async () => {
		const contexts: Array<string> = []
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				contexts.push(
					context.messages
						.map((message) =>
							typeof message.content === "string"
								? message.content
								: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
						)
						.join(" | "),
				)
				return makeAssistantReply(model, null, `Echo ${extractLastUserText(context)}`, 1, 1)
			}),
		)
		const turn = (
			number: number,
			text: string,
			unpublished: ReadonlyArray<number> = [],
		): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
			unpublishedOperationIds: unpublished.map((n) => `turn:${n}`),
		})
		try {
			await Effect.runPromise(runPiDurableTurn(backend, turn(1, "lost")))
			const conversation = await (
				await backend.pi()
			).conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
			if (conversation === undefined) {
				throw new Error("The session has no conversation.")
			}
			const entries = vi.spyOn(
				Object.getPrototypeOf(conversation) as typeof conversation,
				"entries",
			)
			const scans = () =>
				entries.mock.calls.filter(
					([query]) => query.order === "ascending" && query.maxEntryId === undefined,
				).length
			await Effect.runPromise(runPiDurableTurn(backend, turn(2, "also lost", [1])))
			const afterFirst = scans()
			await Effect.runPromise(runPiDurableTurn(backend, turn(3, "kept", [1, 2])))
			await Effect.runPromise(runPiDurableTurn(backend, turn(4, "next")))
			expect(contexts).toEqual(["lost", "also lost", "kept", "kept | Echo kept | next"])
			// Turn 1's omission is recorded once; turn 3 reads only turn 2's entries, not turn 1's again.
			expect(scans() - afterFirst).toBe(1)
		} finally {
			vi.restoreAllMocks()
			await backend.close()
		}
	})

	it.each([1, 5, 10, 30])(
		"counts cleanup before admission across %i unpublished turns",
		async (streak) => {
			const repetitions = process.env["CHECKFU_MEASURE_PI_CLEANUP"] === "1" ? 5 : 1
			let timing: { readonly admissionMs: number; readonly lockMs: number } | undefined
			for (let sample = 0; sample < repetitions; sample += 1) {
				const contexts: Array<string> = []
				const backend = await createInMemoryPiDurableBackend(
					makeScriptedPiModels(async (model, context) => {
						contexts.push(
							context.messages
								.filter(({ role }) => role === "user")
								.map((message) =>
									typeof message.content === "string"
										? message.content
										: message.content
												.map((part) => (part.type === "text" ? part.text : ""))
												.join(""),
								)
								.join("|"),
						)
						return makeAssistantReply(model, null, "ok", 1, 1)
					}),
				)
				let admission:
					| {
							from: number
							to: number
							submittedAt: number
							enterAt: number
							operationId: string
							historicalInputReads: number
							currentInputReads: number
							inputSubmissions: number
							markerReads: number
							priorWaits: number
					  }
					| undefined
				const inputLookup = backend.storage.submissionByRequest.bind(backend.storage)
				const pi = await backend.pi()
				const markerIds = new Set<Parameters<typeof pi.submission>[0]>()
				vi.spyOn(backend.storage, "submissionByRequest").mockImplementation(
					async (id, requestId, context) => {
						const record = await inputLookup(id, requestId, context)
						if (admission !== undefined) {
							if (requestId.startsWith("omit:turn:")) {
								admission.markerReads += 1
								if (record !== undefined) {
									markerIds.add(record.id)
								}
							} else if (requestId === admission.operationId) {
								admission.currentInputReads += 1
							} else if (requestId.startsWith("turn:")) {
								admission.historicalInputReads += 1
							}
						}
						return record
					},
				)
				const lookupSubmission = pi.submission.bind(pi)
				const observed = new WeakSet()
				vi.spyOn(pi, "submission").mockImplementation(async (...args) => {
					const handle = await lookupSubmission(...args)
					if (handle !== undefined && markerIds.has(args[0]) && !observed.has(handle)) {
						observed.add(handle)
						const wait = handle.wait.bind(handle)
						vi.spyOn(handle, "wait").mockImplementation((...options) => {
							if (admission !== undefined) {
								admission.priorWaits += 1
							}
							return wait(...options)
						})
					}
					return handle
				})
				const measured: PiDurableBackend = {
					...backend,
					withLock: (effect) =>
						backend.withLock(
							Effect.gen(function* () {
								const start = performance.now()
								const result = yield* effect
								if (admission !== undefined && admission.enterAt >= start) {
									admission.from = start
									admission.to = performance.now()
								}
								return result
							}),
						),
					enterWorkspace: (turn, operationId) => {
						if (admission !== undefined) {
							admission.enterAt = performance.now()
						}
						return backend.enterWorkspace(turn, operationId)
					},
					submit: (text, operationId) => {
						if (admission !== undefined) {
							admission.submittedAt = performance.now()
							admission.inputSubmissions += 1
						}
						return backend.submit(text, operationId)
					},
				}
				try {
					const costs = []
					for (let turn = 1; turn <= streak + 1; turn += 1) {
						const historical = turn > streak ? 0 : turn - 1
						const request = {
							...turnRequest(turn, `turn-${turn}`),
							unpublishedOperationIds: Array.from(
								{ length: historical },
								(_, index) => `turn:${index + 1}`,
							),
						}
						const written = storedWrites.length
						const start = performance.now()
						const metrics = {
							from: 0,
							to: 0,
							enterAt: -1,
							submittedAt: 0,
							operationId: request.operationId,
							historicalInputReads: 0,
							currentInputReads: 0,
							inputSubmissions: 0,
							markerReads: 0,
							priorWaits: 0,
						}
						admission = metrics
						const outcome = await Effect.runPromise(runPiDurableTurn(measured, request))
						admission = undefined
						expect(outcome.ok).toBe(true)
						expect(metrics.from).toBeGreaterThanOrEqual(start)
						expect(metrics.submittedAt).toBeGreaterThanOrEqual(metrics.from)
						expect(metrics.to).toBeGreaterThanOrEqual(metrics.submittedAt)
						const omissionWrites = storedWrites
							.slice(written)
							.filter(({ kind }) => kind === "checkfu.omit_unanswered").length
						costs.push({
							historical,
							historicalInputReads: metrics.historicalInputReads,
							currentInputReads: metrics.currentInputReads,
							inputSubmissions: metrics.inputSubmissions,
							markerReads: metrics.markerReads,
							priorWaits: metrics.priorWaits,
							omissionWrites,
						})
						if (turn === streak) {
							timing = {
								admissionMs: metrics.submittedAt - start,
								lockMs: metrics.to - metrics.from,
							}
						}
					}
					if (process.env["CHECKFU_MEASURE_PI_CLEANUP"] === "1") {
						process.stdout.write(`${JSON.stringify({ streak, sample, costs, timing })}\n`)
					}
					expect(costs.reduce((sum, row) => sum + row.historical, 0)).toBe(
						(streak * (streak - 1)) / 2,
					)
					expect(
						costs.every(
							({ historical, historicalInputReads, currentInputReads, inputSubmissions }) =>
								historicalInputReads === historical &&
								currentInputReads === 5 &&
								inputSubmissions === 1,
						),
					).toBe(true)
					expect(costs.map(({ markerReads }) => markerReads)).toEqual(
						Array.from({ length: streak + 1 }, (_, index) =>
							index === 0 || index === streak ? 0 : index + 1,
						),
					)
					expect(costs.map(({ priorWaits }) => priorWaits)).toEqual(
						Array.from({ length: streak + 1 }, (_, index) =>
							index === streak ? 0 : Math.max(0, index - 1),
						),
					)
					expect(costs.map(({ omissionWrites }) => omissionWrites)).toEqual(
						Array.from({ length: streak + 1 }, (_, index) => (index > 0 && index < streak ? 1 : 0)),
					)
					expect(contexts.slice(0, streak)).toEqual(
						Array.from({ length: streak }, (_, index) => `turn-${index + 1}`),
					)
					expect(contexts.at(-1)).toBe(`turn-${streak}|turn-${streak + 1}`)
				} finally {
					vi.restoreAllMocks()
					await backend.close()
				}
			}
		},
	)

	it("resumes historical cleanup after the session object changes", async () => {
		const seen: Array<string> = []
		const models = makeScriptedPiModels(async (model, context) => {
			seen.push(
				context.messages
					.filter(({ role }) => role === "user")
					.map((message) =>
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					)
					.join("|"),
			)
			return makeAssistantReply(model, null, "ok", 1, 1)
		})
		const first = await createInMemoryPiDurableBackend(models)
		const readMarker = (turn: number) =>
			first.storage.submissionByRequest(
				ROOT_CONVERSATION_ID,
				`omit:turn:${turn}`,
				BACKGROUND_CONTEXT,
			)
		const send = (backend: PiDurableBackend, turn: number, history: ReadonlyArray<number>) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					...turnRequest(turn, `turn-${turn}`),
					unpublishedOperationIds: history.map((previous) => `turn:${previous}`),
				}),
			)
		expect((await send(first, 1, [])).ok).toBe(true)
		expect((await send(first, 2, [1])).ok).toBe(true)
		const complete = await readMarker(1)
		expect(complete).toMatchObject({ status: "done" })
		expect(await readMarker(2)).toBeUndefined()
		first.retire()
		const restarted = await createInMemoryPiDurableBackend(models, 1, undefined, undefined, {
			storage: first.storage,
		})
		try {
			expect((await send(restarted, 3, [1, 2])).ok).toBe(true)
			expect(await readMarker(1)).toEqual(complete)
			expect(await readMarker(2)).toMatchObject({ status: "done" })
			expect(seen).toEqual(["turn-1", "turn-2", "turn-3"])
		} finally {
			await restarted.close()
		}
	})

	it("makes a recovery probe wait while the same turn's admission waits for a predecessor to drain", async () => {
		let releaseFirst: () => void = () => undefined
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		const prompts: Array<string> = []
		const real = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "first") {
					await firstHeld
				}
				return makeAssistantReply(model, null, `Echo ${prompt}`, 1, 1)
			}),
		)
		let releaseDrain: () => void = () => undefined
		const drainHeld = new Promise<void>((resolve) => {
			releaseDrain = resolve
		})
		let draining = false
		const backend: PiDurableBackend = {
			...real,
			abort: () => Effect.succeed(true),
			wait: async (operationId, signal) => {
				if (operationId === "turn:1") {
					draining = true
					await drainHeld
				}
				return real.wait(operationId, signal)
			},
		}
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const until = async (condition: () => boolean) => {
			while (!condition()) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
		}
		try {
			const first = Effect.runPromise(runPiDurableTurn(real, turn(1, "first")))
			await until(() => prompts.length === 1)
			const second = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second")))
			await until(() => draining)
			let probed = false
			const recovery = Effect.runPromise(recoverPiDurableTurn(backend, "turn:2")).then(
				(outcome) => {
					probed = true
					return outcome
				},
			)
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 30)
			})
			expect(probed).toBe(false)
			releaseFirst()
			releaseDrain()
			await first
			expect(await second).toMatchObject({ ok: true, reply: { text: "Echo second" } })
			expect(await recovery).toMatchObject({ ok: true, reply: { text: "Echo second" } })
		} finally {
			releaseFirst()
			releaseDrain()
			await real.close()
		}
	})

	it("keeps a recovery probe waiting while any of a turn's overlapping admissions is still under way", async () => {
		let releaseFirst: () => void = () => undefined
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		const prompts: Array<string> = []
		const real = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "first") {
					await firstHeld
				}
				return makeAssistantReply(model, null, `Echo ${prompt}`, 1, 1)
			}),
		)
		let releaseDrain: () => void = () => undefined
		const drainHeld = new Promise<void>((resolve) => {
			releaseDrain = resolve
		})
		let draining = 0
		const backend: PiDurableBackend = {
			...real,
			abort: () => Effect.succeed(true),
			wait: async (operationId, signal) => {
				if (operationId === "turn:1") {
					draining += 1
					await drainHeld
				}
				return real.wait(operationId, signal)
			},
		}
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const until = async (condition: () => boolean) => {
			while (!condition()) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
		}
		try {
			const first = Effect.runPromise(runPiDurableTurn(real, turn(1, "first")))
			await until(() => prompts.length === 1)
			const original = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second")))
			await until(() => draining === 1)
			const retry = Effect.runFork(runPiDurableTurn(backend, turn(2, "second")))
			await until(() => draining === 2)
			await Effect.runPromise(Fiber.interrupt(retry))
			let probed = false
			const recovery = Effect.runPromise(recoverPiDurableTurn(backend, "turn:2")).then(
				(outcome) => {
					probed = true
					return outcome
				},
			)
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 30)
			})
			expect(probed).toBe(false)
			releaseFirst()
			releaseDrain()
			await first
			expect(await original).toMatchObject({ ok: true, reply: { text: "Echo second" } })
			expect(await recovery).toMatchObject({ ok: true, reply: { text: "Echo second" } })
		} finally {
			releaseFirst()
			releaseDrain()
			await real.close()
		}
	})

	const failingTurn = (backend: InMemoryPiDurableBackend, logger?: Logger.Logger<unknown, void>) =>
		Effect.runPromise(
			runPiDurableTurn(backend, {
				operationId: "turn:1",
				unpublishedOperationIds: [],
				turn: 1,
				provider: "openai",
				modelId: "gpt-4o-mini",
				system: null,
				text: "trigger error",
			}).pipe(
				logger === undefined
					? (effect) => effect
					: Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
			),
		)

	const failingBackend = (errorMessage: string) => {
		let calls = 0
		return {
			calls: () => calls,
			backend: createInMemoryPiDurableBackend(
				makeScriptedPiModels(async (model) => {
					calls += 1
					return { ...makeAssistantReply(model, null, "", 4, 0), stopReason: "error", errorMessage }
				}),
			),
		}
	}

	it("reports a redacted provider failure for an unanswered turn without echoing secrets", async () => {
		const failing = failingBackend(
			`400 {"type":"error","error":{"type":"invalid_request_error","message":"Key sk-proj-SECRET98765abc was rejected for https://api.example.test/v1?token=SECRET_QUERY_98765"},"echo":"SECRET_ECHOED_PAYLOAD_98765"}`,
		)
		const backend = await failing.backend
		const warnLogs: Array<{
			readonly level: string
			readonly message: unknown
			readonly annotations: ReadonlyRecord<string, unknown>
		}> = []
		try {
			const result = await failingTurn(
				backend,
				Logger.make(({ logLevel, message, fiber }) => {
					warnLogs.push({
						level: logLevel,
						message,
						annotations: fiber.getRef(References.CurrentLogAnnotations),
					})
				}),
			)
			const expected =
				"OpenAI returned 400: Key [redacted] was rejected for https://api.example.test/v1"
			expect(result).toMatchObject({
				ok: false,
				error: { error_type: "model_request_failed_error", message: expected, terminal: false },
			})
			expect(failing.calls()).toBe(1)
			const serialized = JSON.stringify([result, warnLogs])
			for (const secret of [
				"SECRET98765abc",
				"SECRET_QUERY_98765",
				"SECRET_ECHOED_PAYLOAD_98765",
			]) {
				expect(serialized).not.toContain(secret)
			}
			expect(warnLogs).toContainEqual({
				level: "Warn",
				message: ["pi turn unanswered"],
				annotations: {
					operationId: "turn:1",
					provider: "openai",
					reason: "model_error",
					status: 400,
					error_type: "model_request_failed_error",
					message: expected,
				},
			})
		} finally {
			await backend.close()
		}
	})

	it("fails a credit shortfall as a billing error without retrying it", async () => {
		const failing = failingBackend(
			'402: {"message":"This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford 5000.","code":402}',
		)
		const backend = await failing.backend
		try {
			expect(await failingTurn(backend)).toMatchObject({
				ok: false,
				error: {
					error_type: "billing_error",
					message:
						"OpenAI returned 402: This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford 5000.",
					terminal: false,
				},
			})
			expect(failing.calls()).toBe(1)
		} finally {
			await backend.close()
		}
	})

	it("reports a rate limit after one request", async () => {
		const failing = failingBackend('429 {"error":{"message":"Rate limit reached"}}')
		const backend = await failing.backend
		try {
			expect(await failingTurn(backend)).toMatchObject({
				ok: false,
				error: {
					error_type: "model_rate_limited_error",
					message: "OpenAI returned 429: Rate limit reached",
				},
			})
			expect(failing.calls()).toBe(1)
		} finally {
			await backend.close()
		}
	})

	it("reports an unavailable provider after one request", async () => {
		const failing = failingBackend("503 Service Unavailable")
		const backend = await failing.backend
		try {
			expect(await failingTurn(backend)).toMatchObject({
				ok: false,
				error: {
					error_type: "model_request_failed_error",
					message: "OpenAI returned 503: Service Unavailable",
				},
			})
			expect(failing.calls()).toBe(1)
		} finally {
			await backend.close()
		}
	})

	it("aggregates thinking across multi-round Pi turns even when the final reply omits thinking", async () => {
		const registry = createCheckfuRegistry()
		registry.install({
			name: "lookup",
			tools: [
				{
					name: "lookup",
					description: "Look up a note.",
					parameters: { type: "object", properties: {} },
					replay: "safe",
					execute: () => Promise.resolve({ output: [{ type: "text", text: "note-value" }] }),
				},
			],
		})
		let call = 0
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				call += 1
				const hasToolResult = context.messages.some((message) => message.role === "toolResult")
				const prompt = extractLastUserText(context)
				if (prompt === "round 1 thinking only") {
					if (!hasToolResult) {
						return {
							...makeAssistantReply(model, "First round plan.", "", 10, 4),
							content: [
								{ type: "thinking", thinking: "First round plan." },
								{ type: "toolCall", id: "call-1", name: "lookup", arguments: {} },
							],
							stopReason: "toolUse",
						}
					}
					return makeAssistantReply(model, null, "Short final answer.", 12, 3)
				}
				if (prompt === "both rounds think") {
					if (call === 3) {
						return {
							...makeAssistantReply(model, "Step A.", "", 10, 4),
							content: [
								{ type: "thinking", thinking: "Step A." },
								{ type: "toolCall", id: "call-2", name: "lookup", arguments: {} },
							],
							stopReason: "toolUse",
						}
					}
					return makeAssistantReply(model, "Step B.", "Combined answer.", 14, 5)
				}
				return makeAssistantReply(model, null, "Fallback.", 1, 1)
			}),
			1,
			registry,
		)
		try {
			const first = await Effect.runPromise(
				runPiDurableTurn(backend, turnRequest(1, "round 1 thinking only")),
			)
			expect(first).toMatchObject({
				ok: true,
				reply: {
					thinking: "First round plan.",
					text: "Short final answer.",
					stop_reason: { type: "end_turn" },
				},
			})
			expect(await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))).toEqual(first)

			const second = await Effect.runPromise(
				runPiDurableTurn(backend, turnRequest(2, "both rounds think")),
			)
			expect(second).toMatchObject({
				ok: true,
				reply: {
					thinking: "Step A.\n\nStep B.",
					text: "Combined answer.",
					stop_reason: { type: "end_turn" },
				},
			})
			expect(await Effect.runPromise(recoverPiDurableTurn(backend, "turn:2"))).toEqual(second)
		} finally {
			await backend.close()
		}

		// Multi-round and intra-message thinking are bounded at MAX_THINKING_TEXT_LENGTH consistently with clampHarnessReply.
		const nearLimit = "t".repeat(MAX_THINKING_TEXT_LENGTH - 1)
		const baseUsage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}
		const round1: AssistantMessage = {
			role: "assistant",
			content: [{ type: "thinking", thinking: nearLimit }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: baseUsage,
			stopReason: "toolUse",
			timestamp: 1,
		}
		const round2: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Second round overflow." },
				{ type: "text", text: "Done." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: baseUsage,
			stopReason: "stop",
			timestamp: 2,
		}
		expect(
			mapAssistantMessageToOutcome(round2, { input_tokens: 2, output_tokens: 2 }, [round1, round2]),
		).toMatchObject({
			ok: true,
			reply: { thinking: `${nearLimit}\n`, text: "Done." },
		})

		const intraMessage: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: nearLimit },
				{ type: "thinking", thinking: "nextThought" },
				{ type: "text", text: "Done." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: baseUsage,
			stopReason: "stop",
			timestamp: 3,
		}
		expect(
			mapAssistantMessageToOutcome(intraMessage, { input_tokens: 1, output_tokens: 1 }),
		).toMatchObject({
			ok: true,
			reply: { thinking: `${nearLimit}\n`, text: "Done." },
		})
	})
})
