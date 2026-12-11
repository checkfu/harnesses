import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { CompactionTask, GenerationTask, Harness, MemoryStorage } from "@earendil-works/pi-durable"
import { expect, it, vi } from "vitest"
import { PI_HARNESS_SETTINGS } from "../src/Pi/PiContextBudget.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { interruptPiRequestsOnOpen } from "../src/Pi/PiRequestRecovery.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

// Keep the durable data when its former Harness closes, as a Worker storage binding does.
class ReopenableStorage extends MemoryStorage {
	override async close() {}
}

it.each(["request", "retry"] as const)(
	"does not resend a %s checkpoint written with the old Pi policy",
	async (phase) => {
		const storage = new ReopenableStorage()
		const requests: Array<string> = []
		const original = Promise.withResolvers<void>()
		const models = makeScriptedPiModels(async (model, context, signal) => {
			const input = extractLastUserText(context)
			requests.push(input)
			const reply = makeAssistantReply(model, null, `Answer to ${input}`, 4, 2)
			if (requests.length !== 1) {
				return reply
			}
			original.resolve()
			if (phase === "request") {
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
			}
			return { ...reply, stopReason: "error", errorMessage: "503 Service Unavailable" }
		})
		const open = (prior: boolean) =>
			Harness.open(
				storage,
				{
					models,
					registry: createCheckfuRegistry(),
					settings: prior ? { retry: { maxRetries: 3, baseDelayMs: 60_000 } } : PI_HARNESS_SETTINGS,
					now: () => (prior ? 1000 : 10_000_000),
				},
				BACKGROUND_CONTEXT,
			)
		const previous = await open(true)
		const root = await previous.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "openai", modelId: "gpt-4o-mini" } },
		})
		const submitted = await root.submit({ type: "input", content: "Earlier" }, BACKGROUND_CONTEXT)
		try {
			await original.promise
			await vi.waitFor(async () => {
				const { tasks } = await previous.inspect(BACKGROUND_CONTEXT)
				expect(
					tasks.find(({ record }) => record.kind === GenerationTask.definition.name)?.record.state,
				).toMatchObject({ checkpoint: { phase } })
			})
		} finally {
			await previous.close(BACKGROUND_CONTEXT)
		}

		const replacement = await open(false)
		try {
			await interruptPiRequestsOnOpen(replacement, BACKGROUND_CONTEXT)
			replacement.resume()
			const earlier = await replacement.submission(submitted.id, BACKGROUND_CONTEXT)
			expect(await earlier?.wait(BACKGROUND_CONTEXT)).toMatchObject({
				status: "unanswered",
				reason: "aborted",
			})
			expect(requests).toEqual(["Earlier"])
			const next = await (
				await replacement.root(BACKGROUND_CONTEXT)
			).submit({ type: "input", content: "Next" }, BACKGROUND_CONTEXT)
			expect(await next.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: "done" })
			expect(requests).toEqual(["Earlier", "Next"])
		} finally {
			await replacement.close(BACKGROUND_CONTEXT)
		}
	},
)

it("interrupts the generation that was waiting for a started compaction", async () => {
	const storage = new ReopenableStorage()
	const requests: Array<string> = []
	const summarizing = Promise.withResolvers<void>()
	const models = makeScriptedPiModels(async (model, context, signal) => {
		const input = extractLastUserText(context)
		if (input.startsWith("<conversation>")) {
			requests.push("summary")
			if (requests.length === 2) {
				summarizing.resolve()
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
			}
			return makeAssistantReply(model, null, "Summary", 12, 3)
		}
		requests.push(input)
		return makeAssistantReply(model, null, "detail ".repeat(12_000), 120_000, 1)
	})
	const open = () =>
		Harness.open(
			storage,
			{ models, registry: createCheckfuRegistry(), settings: PI_HARNESS_SETTINGS },
			BACKGROUND_CONTEXT,
		)
	const prior = await open()
	const root = await prior.root(BACKGROUND_CONTEXT, {
		agent: { model: { provider: "openai", modelId: "gpt-4o-mini" } },
	})
	const first = await root.submit({ type: "input", content: "Remember this" }, BACKGROUND_CONTEXT)
	expect(await first.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: "done" })
	const second = await root.submit({ type: "input", content: "Draft" }, BACKGROUND_CONTEXT)
	try {
		await summarizing.promise
		const { tasks } = await prior.inspect(BACKGROUND_CONTEXT)
		const generation = tasks.find(({ record }) => record.kind === GenerationTask.definition.name)
		expect(generation).toBeDefined()
		expect(
			tasks.find(({ record }) => record.kind === CompactionTask.definition.name)?.record,
		).toMatchObject({ owner: generation?.record.id, state: { checkpoint: { phase: "summarize" } } })
	} finally {
		await prior.close(BACKGROUND_CONTEXT)
	}
	const replacement = await open()
	try {
		await interruptPiRequestsOnOpen(replacement, BACKGROUND_CONTEXT)
		replacement.resume()
		const interrupted = await replacement.submission(second.id, BACKGROUND_CONTEXT)
		expect(await interrupted?.wait(BACKGROUND_CONTEXT)).toMatchObject({
			status: "unanswered",
			reason: "aborted",
		})
		expect(requests).toEqual(["Remember this", "summary"])
	} finally {
		await replacement.close(BACKGROUND_CONTEXT)
	}
})
