import type { AssistantMessage } from "@earendil-works/pi-ai"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { expect, it } from "vitest"
import { observeSessionPreviews, previewModelRequests } from "../src/Pi/PiEventPreviews.ts"
import type { PreviewPacket } from "../src/Harness/TurnPreviews.ts"

it("indexes the text blocks of one reply and emits only a thinking start", async () => {
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "preview-fixture",
		model: "preview-fixture",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 123,
	}
	const stream = createAssistantMessageEventStream()
	const packets: Array<PreviewPacket> = []
	const request = { turn: 1, segment: 2 }
	const observed = observeSessionPreviews(stream, "sess_preview", request, (packet) =>
		packets.push(packet),
	)
	stream.push({ type: "text_delta", contentIndex: 0, delta: "First", partial })
	stream.push({ type: "thinking_start", contentIndex: 1, partial })
	stream.push({ type: "thinking_delta", contentIndex: 1, delta: "Internal", partial })
	stream.push({ type: "text_delta", contentIndex: 2, delta: "Sec", partial })
	stream.push({ type: "text_delta", contentIndex: 2, delta: "ond", partial })
	stream.push({ type: "done", reason: "stop", message: partial })
	const observedTypes: Array<string> = []
	for await (const event of observed) {
		observedTypes.push(event.type)
	}
	expect(observedTypes).toEqual([
		"text_delta",
		"thinking_start",
		"thinking_delta",
		"text_delta",
		"text_delta",
		"done",
	])

	const starts = packets.flatMap(({ event }) => (event.type === "event_start" ? [event.event] : []))
	const deltas = packets.flatMap(({ event, offset }) =>
		event.type === "event_delta" ? [{ ...event, offset }] : [],
	)
	expect(starts.map(({ type }) => type)).toEqual(["agent.message", "agent.thinking"])
	expect(packets.every((packet) => packet.request === request)).toBe(true)
	expect(deltas.map(({ event_id }) => event_id)).toEqual(Array(3).fill(starts[0]!.id))
	expect(deltas.map(({ delta, offset }) => [delta.index, delta.content.text, offset])).toEqual([
		[0, "First", 1],
		[1, "Sec", 2],
		[1, "ond", 3],
	])
})

it("leaves a subagent's model requests out of the turn's previews", async () => {
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "preview-fixture",
		model: "preview-fixture",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 7,
	}
	const streamSimple = () => {
		const stream = createAssistantMessageEventStream()
		stream.push({ type: "text_delta", contentIndex: 0, delta: "text", partial })
		stream.push({ type: "done", reason: "stop", message: partial })
		return stream
	}
	const packets: Array<PreviewPacket> = []
	const models = previewModelRequests(
		{ streamSimple } as unknown as Parameters<typeof previewModelRequests>[0],
		"sess_preview",
		() => ({ turn: 1, segment: 1 }),
		(packet) => packets.push(packet),
		(providerSessionId) => providerSessionId === "child",
	)
	const drain = async (sessionId: string) => {
		for await (const _event of models.streamSimple(
			undefined as never,
			undefined as never,
			{ sessionId },
		)) {
			// Draining runs the observer.
		}
	}
	await drain("child")
	expect(packets).toEqual([])
	await drain("root")
	expect(packets.length).toBeGreaterThan(0)
})
