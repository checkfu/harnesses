import { makePreviewEvents } from "../Protocol/PreviewEvents.ts"
import type { PreviewPacket, PreviewRequest } from "../Protocol/PreviewEvents.ts"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"

export const observeSessionPreviews = (
	source: AssistantMessageEventStream,
	sessionId: string,
	request: PreviewRequest,
	publish: (packet: PreviewPacket) => void,
): AssistantMessageEventStream => {
	const original = source[Symbol.asyncIterator].bind(source)
	source[Symbol.asyncIterator] = async function* () {
		const events = makePreviewEvents(sessionId, request, publish)
		for await (const event of { [Symbol.asyncIterator]: original }) {
			switch (event.type) {
				case "thinking_start":
					events.start("agent.thinking", event.partial.timestamp)
					break
				case "text_start":
					events.start("agent.message", event.partial.timestamp)
					break
				case "text_delta":
					events.start("agent.message", event.partial.timestamp)
					events.text(event.contentIndex, event.delta, event.partial.timestamp)
					break
				default:
					break
			}
			yield event
		}
	}
	return source
}

export const previewModelRequests = (
	models: MutableModels,
	sessionId: string,
	request: () => PreviewRequest | undefined,
	publish: (packet: PreviewPacket) => void,
	/** Model requests of subagents, whose text is not the turn's reply. */
	unpreviewed: (providerSessionId: string | undefined) => boolean = () => false,
): MutableModels => ({
	...models,
	streamSimple: (model, context, options) => {
		const owner = unpreviewed(options?.sessionId) ? undefined : request()
		const source = models.streamSimple(model, context, options)
		return owner === undefined ? source : observeSessionPreviews(source, sessionId, owner, publish)
	},
})
