import * as Schema from "effect/Schema"

export interface NativeInputImageGuard {
	readonly count: number
	readonly prompt: string
	readonly alternatePrompt?: string
	readonly rejected: () => boolean
	readonly reject: () => void
}

const isObject = Schema.is(Schema.JsonObject)
const isArray = Schema.is(Schema.Array(Schema.Json))
const partsByDialect = {
	chat: { image: "image_url", text: "text" },
	anthropic: { image: "image", text: "text" },
	openai: { image: "input_image", text: "input_text" },
} as const

type ImageDialect = keyof typeof partsByDialect

const imageType = /^image\/[a-z0-9][a-z0-9.+-]*$(?!\s)/i
const imageDataUrl = /^data:image\/[a-z0-9][a-z0-9.+-]*;base64,/i

const base64Image = (data: unknown): boolean => {
	if (typeof data !== "string" || !/^[a-z0-9+/]+={0,2}$(?!\s)/i.test(data)) {
		return false
	}
	return data.endsWith("=") ? data.length % 4 === 0 : data.length % 4 !== 1
}

const inlineImage = (part: Schema.JsonObject, dialect: ImageDialect) => {
	if (dialect === "anthropic") {
		const source = part["source"]
		return (
			isObject(source) &&
			source["type"] === "base64" &&
			typeof source["media_type"] === "string" &&
			imageType.test(source["media_type"]) &&
			base64Image(source["data"])
		)
	}
	const source = part["image_url"]
	const url = dialect === "chat" && isObject(source) ? source["url"] : source
	if (typeof url !== "string") {
		return false
	}
	const header = imageDataUrl.exec(url)?.[0]
	return header !== undefined && base64Image(url.slice(header.length))
}

const matchesPromptText = (
	text: string,
	guard: NativeInputImageGuard,
	dialect: ImageDialect,
): boolean => {
	if (dialect === "chat") {
		const lines = text.split("\n")
		return (
			lines.includes(guard.prompt) ||
			(guard.alternatePrompt !== undefined &&
				guard.alternatePrompt.length > 0 &&
				lines.includes(guard.alternatePrompt))
		)
	}
	return text === guard.prompt
}

const carriesImages = (request: unknown, guard: NativeInputImageGuard, dialect: ImageDialect) => {
	if (!isArray(request)) {
		return false
	}
	const shape = partsByDialect[dialect]
	let currentImages: number | undefined
	for (const message of request.filter(isObject)) {
		const content = message["content"]
		if (!isArray(content)) {
			if (
				message["role"] === "user" &&
				typeof content === "string" &&
				(guard.prompt.length === 0 || matchesPromptText(content, guard, dialect))
			) {
				currentImages = 0
			}
			continue
		}
		const parts = content.filter(isObject)
		const images = parts.filter((part) => part["type"] === shape.image)
		if (images.length > 0) {
			if (message["role"] !== "user" || !images.every((part) => inlineImage(part, dialect))) {
				return false
			}
		}
		if (message["role"] !== "user") {
			continue
		}
		const hasPrompt =
			guard.prompt.length === 0
				? images.length > 0 || !parts.some((part) => part["type"] === "tool_result")
				: parts.some(
						(part) =>
							part["type"] === shape.text &&
							typeof part["text"] === "string" &&
							matchesPromptText(part["text"], guard, dialect),
					)
		if (hasPrompt) {
			// A native runner may normalize the admitted image before sending it.
			currentImages = images.length
		} else if (images.length > 0) {
			currentImages = undefined
		}
	}
	return currentImages === guard.count
}

export const rejectMissingNativeImages = (
	guard: NativeInputImageGuard | undefined,
	request: unknown,
	dialect: ImageDialect,
	active: () => boolean,
	signal: AbortSignal,
): Response | undefined => {
	if (guard === undefined) {
		return undefined
	}
	if (guard.rejected()) {
		return new Response(null, { status: 422 })
	}
	if (carriesImages(request, guard, dialect)) {
		return undefined
	}
	if (!active() || signal.aborted) {
		return new Response(null, { status: 403 })
	}
	guard.reject()
	return new Response(null, { status: 422 })
}
