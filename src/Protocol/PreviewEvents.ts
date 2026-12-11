import type { SessionEventPreview, SessionPreviewType } from "./ProtocolSchemas.ts"
import { modelEventId } from "./PreviewId.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "./SessionFields.ts"
import { truncateText } from "./TextBounds.ts"

export interface PreviewRequest {
	readonly turn: number
	readonly segment: number
}

export interface PreviewPacket {
	readonly event: SessionEventPreview
	readonly offset: number
	readonly request: PreviewRequest
}

export const makePreviewEvents = (
	session: string,
	request: PreviewRequest,
	publish: (packet: PreviewPacket) => void,
	onText?: (index: number, text: string) => void,
) => {
	const started = new Set<SessionPreviewType>()
	const indexes = new Map<number, number>()
	let size = 0
	let offset = 0

	const start = (type: SessionPreviewType, timestamp: number) => {
		const id = modelEventId(session, request.turn, timestamp, type)
		if (!started.has(type)) {
			started.add(type)
			publish({ request, offset: 0, event: { type: "event_start", event: { id, type } } })
		}
		return id
	}

	return {
		start,
		hasText: () => size > 0,
		text: (part: number, delta: string, timestamp: number) => {
			if (delta.length === 0 || size === MAX_MESSAGE_TEXT_LENGTH) {
				return
			}
			const text = truncateText(delta, MAX_MESSAGE_TEXT_LENGTH - size)
			size = text.length < delta.length ? MAX_MESSAGE_TEXT_LENGTH : size + text.length
			if (text.length === 0) {
				return
			}

			const id = start("agent.message", timestamp)
			const index = indexes.get(part) ?? indexes.size
			indexes.set(part, index)
			onText?.(index, text)
			publish({
				request,
				offset: ++offset,
				event: {
					type: "event_delta",
					event_id: id,
					delta: { type: "content_delta", index, content: { type: "text", text } },
				},
			})
		},
	}
}
