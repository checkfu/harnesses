import type { StreamOptions, TranscriptContext } from "@earendil-works/pi-ai"
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode"
import * as Predicate from "effect/Predicate"

type ToolResult = Extract<TranscriptContext["messages"][number], { role: "toolResult" }>
type PayloadHook = NonNullable<StreamOptions["onPayload"]>

const isRecord = (value: unknown): value is object =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value)

const restoreToolContent = (item: unknown, results: ReadonlyMap<string, ToolResult | null>) => {
	if (
		!isRecord(item) ||
		!Predicate.hasProperty(item, "type") ||
		(item.type !== "function_call_output" && item.type !== "custom_tool_call_output") ||
		!Predicate.hasProperty(item, "call_id") ||
		typeof item.call_id !== "string" ||
		!Predicate.hasProperty(item, "output") ||
		!isList(item.output)
	) {
		return item
	}
	const content = results.get(item.call_id)?.content
	if (content === undefined) {
		return item
	}
	const sourceImages = content.filter((part) => part.type === "image")
	const text = content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
	if (sourceImages.length === 0 || text.trim() === "") {
		return item
	}

	// The Responses adapter groups all captions in a leading block. Verify the exact
	// same result before restoring its order, and retain the SDK's image descriptors.
	const [caption, ...images] = item.output
	if (
		!Predicate.hasProperty(caption, "type") ||
		caption.type !== "input_text" ||
		!Predicate.hasProperty(caption, "text") ||
		caption.text !== sanitizeSurrogates(text) ||
		sourceImages.length !== images.length ||
		sourceImages.some(({ mimeType, data }, index) => {
			const actual = images[index]
			return (
				!Predicate.hasProperty(actual, "type") ||
				actual.type !== "input_image" ||
				!Predicate.hasProperty(actual, "image_url") ||
				actual.image_url !== `data:${mimeType};base64,${data}`
			)
		})
	) {
		return item
	}
	let image = 0
	return {
		...item,
		output: content.flatMap((part) =>
			part.type === "image"
				? [images[image++]]
				: [{ type: "input_text", text: sanitizeSurrogates(part.text) }],
		),
	}
}

export const orderedResponsesToolContent = (
	context: TranscriptContext,
	next?: PayloadHook,
): PayloadHook | undefined => {
	const results = new Map<string, ToolResult | null>()
	for (const message of context.messages) {
		if (message.role !== "toolResult") {
			continue
		}
		const [id] = message.toolCallId.split("|", 1)
		if (id !== undefined && /^[A-Za-z0-9_-]{1,64}$/u.test(id)) {
			results.set(id, results.has(id) ? null : message)
		}
	}
	if (
		![...results.values()].some((result) => result?.content.some((part) => part.type === "image"))
	) {
		return next
	}
	return async (payload, model) => {
		let ordered: object | undefined
		if (isRecord(payload) && Predicate.hasProperty(payload, "input") && isList(payload.input)) {
			const input = payload.input
			const restored = input.map((item) => restoreToolContent(item, results))
			if (restored.some((item, index) => item !== input[index])) {
				ordered = { ...payload, input: restored }
			}
		}
		const replaced = await next?.(ordered ?? payload, model)
		return replaced === undefined ? ordered : replaced
	}
}
