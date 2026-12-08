import type { AssistantMessage, ImageContent, TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { MAX_IMAGE_INPUT_BYTES } from "../src/Harness/TurnContract.ts"
import type { HarnessImage, HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { actionsExtension, customToolsExtension } from "../src/Pi/PiActions.ts"
import {
	answerPiDurableCall,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import type { PiDurableBackend } from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import type { InMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const png: HarnessImage = { media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" }
const jpeg: HarnessImage = { media_type: "image/jpeg", data: "/9j/4AAQSkZJRgABAQ==" }

const turn = (number: number, text: string, images?: ReadonlyArray<HarnessImage>) =>
	({
		operationId: `turn:${number}`,
		unpublishedOperationIds: [],
		turn: number,
		provider: "openai",
		modelId: "gpt-4o-mini",
		system: null,
		text,
		...(images === undefined ? {} : { images }),
	}) satisfies HarnessTurnRequest

const lastUserContent = (context: TranscriptContext) =>
	context.messages.findLast((message) => message.role === "user")?.content

const textOnly: PiDurableBackend["model"] = (provider, modelId) => {
	const known = models.getModel(provider, modelId)
	return known === undefined ? undefined : { ...known, input: ["text"] }
}

const seen: Array<TranscriptContext> = []
let hang: Promise<void> | undefined
const models = makeScriptedPiModels(async (model, context): Promise<AssistantMessage> => {
	seen.push(context)
	const last = context.messages.at(-1)
	if (last?.role === "toolResult") {
		return makeAssistantReply(model, null, "saw the result", 1, 1)
	}
	const content = lastUserContent(context)
	if (content === "look it up") {
		return {
			...makeAssistantReply(model, null, "", 1, 1),
			content: [{ type: "toolCall", id: "c1", name: "screenshot", arguments: {} }],
			stopReason: "toolUse",
		}
	}
	if (hang !== undefined) {
		const waiting = hang
		hang = undefined
		await waiting
	}
	return makeAssistantReply(model, null, "described", 1, 1)
})

const open = (
	object: Parameters<typeof createInMemoryPiDurableBackend>[4] = {},
): Promise<InMemoryPiDurableBackend> => {
	const registry = createCheckfuRegistry()
	registry.install(
		customToolsExtension([
			{
				type: "custom",
				name: "screenshot",
				description: "Takes a screenshot",
				input_schema: { type: "object", properties: {} },
			},
		]),
	)
	registry.install(actionsExtension(() => undefined))
	return createInMemoryPiDurableBackend(models, 1, registry, undefined, {
		model: (provider, modelId) => models.getModel(provider, modelId),
		...object,
	})
}

const images = (content: ReturnType<typeof lastUserContent>): Array<ImageContent> =>
	typeof content === "string" || content === undefined
		? []
		: content.filter((part): part is ImageContent => part.type === "image")

describe("images in a turn", () => {
	it("hands the user's images to the model as image content next to the text", async () => {
		seen.length = 0
		const backend = await open()
		try {
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turn(1, "what is this?", [png, jpeg]))),
			).toMatchObject({ ok: true, reply: { text: "described" } })
			expect(lastUserContent(seen[0]!)).toEqual([
				{ type: "text", text: "what is this?" },
				{ type: "image", mimeType: "image/png", data: png.data },
				{ type: "image", mimeType: "image/jpeg", data: jpeg.data },
			])
			await Effect.runPromise(runPiDurableTurn(backend, turn(2, "plain")))
			expect(lastUserContent(seen.at(-1)!)).toBe("plain")
		} finally {
			await backend.close()
		}
	})

	it("refuses images for a model without image input before calling it", async () => {
		seen.length = 0
		const backend = await open({ model: textOnly })
		try {
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turn(1, "what is this?", [png]))),
			).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "image_input_unsupported", terminal: true },
			})
			expect(await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))).toBeNull()
			expect(seen).toEqual([])
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turn(1, "text only"))),
			).toMatchObject({ ok: true })
		} finally {
			await backend.close()
		}
	})

	it("refuses images that would not fit in one stored entry", async () => {
		seen.length = 0
		const backend = await open()
		try {
			const large = { media_type: "image/png", data: "A".repeat(MAX_IMAGE_INPUT_BYTES) } as const
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turn(1, "big", [large]))),
			).toMatchObject({ ok: false, error: { error_type: "images_too_large", terminal: true } })
			expect(seen).toEqual([])
		} finally {
			await backend.close()
		}
	})

	it("interrupts a started image request after reopening and accepts a new image turn", async () => {
		seen.length = 0
		hang = new Promise<void>(() => {})
		const first = await open()
		void Effect.runPromiseExit(runPiDurableTurn(first, turn(1, "what is this?", [png])))
		while (seen.length === 0) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 5)
			})
		}
		first.retire()
		const second = await open({ storage: first.storage })
		try {
			expect(await Effect.runPromise(recoverPiDurableTurn(second, "turn:1"))).toMatchObject({
				ok: false,
				error: { _tag: "TurnInterrupted" },
			})
			expect(seen).toHaveLength(1)
			expect(images(lastUserContent(seen[0]!))).toEqual([
				{ type: "image", mimeType: png.media_type, data: png.data },
			])
			expect(
				await Effect.runPromise(runPiDurableTurn(second, turn(2, "describe this", [jpeg]))),
			).toMatchObject({
				ok: true,
				reply: { text: "described" },
			})
			expect(seen).toHaveLength(2)
			expect(images(lastUserContent(seen[1]!))).toEqual([
				{ type: "image", mimeType: jpeg.media_type, data: jpeg.data },
			])
		} finally {
			await second.close()
		}
	})
})

describe("images in a custom tool result", () => {
	const parked = async (backend: InMemoryPiDurableBackend) => {
		const paused = await Effect.runPromise(runPiDurableTurn(backend, turn(1, "look it up")))
		if (paused.ok !== "paused") {
			throw new Error("Expected a parked custom tool.")
		}
		return paused.calls[0]!.tool_use_id
	}

	it("hands the result's images to the model with its text", async () => {
		seen.length = 0
		const backend = await open()
		try {
			const id = await parked(backend)
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, id, {
						type: "result",
						text: "the screen",
						images: [png],
						is_error: false,
					}),
				),
			).toBe("delivered")
			expect(await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))).toMatchObject({
				ok: true,
				reply: { text: "saw the result" },
			})
			const result = seen.at(-1)?.messages.at(-1)
			expect(result?.role === "toolResult" && result.content).toEqual([
				{ type: "text", text: "the screen" },
				{ type: "image", mimeType: "image/png", data: png.data },
			])
		} finally {
			await backend.close()
		}
	})

	it("refuses result images for a model without image input and keeps the call waiting", async () => {
		const backend = await open({ model: textOnly })
		try {
			const id = await parked(backend)
			const refused = await Effect.runPromise(
				Effect.flip(
					answerPiDurableCall(backend, id, {
						type: "result",
						text: "the screen",
						images: [png],
						is_error: false,
					}),
				),
			)
			expect(refused).toMatchObject({
				_tag: "HarnessAnswerRefused",
				error_type: "image_input_unsupported",
			})
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, id, { type: "result", text: "text", is_error: false }),
				),
			).toBe("delivered")
		} finally {
			await backend.close()
		}
	})
})
