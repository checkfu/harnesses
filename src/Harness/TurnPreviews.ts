import { makePreviewEvents } from "../Protocol/PreviewEvents.ts"
import type { PreviewPacket, PreviewRequest } from "../Protocol/PreviewEvents.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"

export type { PreviewPacket, PreviewRequest } from "../Protocol/PreviewEvents.ts"

export interface RuntimeResponsePreview {
	readonly startedAt: number
	readonly text: (part: number, delta: string) => void
	readonly thinking: () => void
	readonly matches: (text: string) => boolean
}

export type StartRuntimePreview = (
	operation: string,
	timestamp?: number,
) => RuntimeResponsePreview | undefined

export const makeTurnPreviews = (session: string, publish: (packet: PreviewPacket) => void) => {
	const owners = new Map<string, PreviewRequest>()
	let lastStamp = 0
	const response: StartRuntimePreview = (operation, timestamp) => {
		const request = owners.get(operation)
		if (request === undefined) {
			return undefined
		}
		const startedAt = timestamp ?? Math.max(Date.now(), lastStamp + 1)
		lastStamp = Math.max(lastStamp, startedAt)
		const active = () => owners.get(operation) === request
		const parts = new Map<number, string>()
		const events = makePreviewEvents(session, request, publish, (index, text) => {
			parts.set(index, (parts.get(index) ?? "") + text)
		})
		return {
			startedAt,
			matches: (text) =>
				events.hasText() &&
				[...parts.values()].join("") === truncateText(text, MAX_MESSAGE_TEXT_LENGTH),
			thinking: () => {
				if (active()) {
					events.start("agent.thinking", startedAt)
				}
			},
			text: (part, delta) => {
				if (active()) {
					events.text(part, delta, startedAt)
				}
			},
		}
	}
	return {
		start: (operation: string, turn: number, segment: number, signal: AbortSignal) => {
			const request = { turn, segment }
			const close = () => {
				if (owners.get(operation) === request) {
					owners.delete(operation)
				}
				signal.removeEventListener("abort", close)
			}
			if (!signal.aborted) {
				owners.set(operation, request)
				signal.addEventListener("abort", close, { once: true })
			}
			return close
		},
		response,
	}
}
