import { modelEventId } from "../Protocol/PreviewId.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import type { SessionPreviewType } from "@checkfu/sdk/Api"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"

import type { PreviewPacket, PreviewRequest } from "../Harness/TurnPreviews.ts"

export const observeSessionPreviews = (
	source: AssistantMessageEventStream,
	sessionId: string,
	request: PreviewRequest,
	publish: (packet: PreviewPacket) => void,
): AssistantMessageEventStream => {
	const original = source[Symbol.asyncIterator].bind(source)
	source[Symbol.asyncIterator] = async function* () {
		const started = new Set<SessionPreviewType>()
		const textBlocks = new Map<number, number>()
		let offset = 0
		let textSize = 0
		for await (const event of { [Symbol.asyncIterator]: original }) {
			if (
				event.type === "thinking_start" ||
				event.type === "text_start" ||
				event.type === "text_delta"
			) {
				const type = event.type === "thinking_start" ? "agent.thinking" : "agent.message"
				const id = modelEventId(sessionId, request.turn, event.partial.timestamp, type)
				if (!started.has(type)) {
					started.add(type)
					publish({ request, event: { type: "event_start", event: { type, id } }, offset: 0 })
				}
				if (event.type === "text_delta" && textSize < MAX_MESSAGE_TEXT_LENGTH) {
					const text = truncateText(event.delta, MAX_MESSAGE_TEXT_LENGTH - textSize)
					if (text.length > 0) {
						const index = textBlocks.get(event.contentIndex) ?? textBlocks.size
						textBlocks.set(event.contentIndex, index)
						textSize += text.length
						offset += 1
						publish({
							request,
							event: {
								type: "event_delta",
								event_id: id,
								delta: { type: "content_delta", index, content: { type: "text", text } },
							},
							offset,
						})
					}
					if (text.length < event.delta.length) {
						textSize = MAX_MESSAGE_TEXT_LENGTH
					}
				}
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
