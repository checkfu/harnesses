import assert from "node:assert/strict"
import * as Schema from "effect/Schema"
import { hostNoteResult } from "../../test/standalone/conformance/host-tool-result.ts"

export const managedVisionInput = {
	media_type: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMKIQlcg0gBg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAcei748l92fnvEAAAAASUVORK5CYII=",
} as const

const ImagePart = Schema.Struct({
	type: Schema.Literal("image_url"),
	image_url: Schema.Struct({ url: Schema.String }),
})
const TextPart = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
const contentParts = Schema.decodeUnknownSync(Schema.Array(Schema.Union([ImagePart, TextPart])))

const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

export const decodeChatRequest = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			messages: Schema.Array(
				Schema.Struct({
					role: Schema.String,
					content: Schema.optionalKey(Schema.Unknown),
				}),
			),
			tools: Schema.Array(
				Schema.Struct({
					type: Schema.String,
					function: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
				}),
			),
		}),
	),
)

export const managedHostNote = (
	call: { readonly id: string; readonly name: string; readonly arguments: object },
	note: string,
) => ({
	id: call.id,
	name: call.name,
	arguments: call.arguments,
	result: hostNoteResult(note),
	is_error: false,
})

export const assertManagedPrompt = (
	request: ReturnType<typeof decodeChatRequest>,
	wrapper: "USER_REQUEST" | "user_query",
	task: string,
	completed: ReadonlyArray<ReturnType<typeof managedHostNote>>,
	withImage = false,
) => {
	const content = request.messages.findLast(({ role }) => role === "user")?.content
	const parts = Array.isArray(content) ? contentParts(content) : undefined
	if (withImage) {
		assert.ok(parts, "Expected the native image in the user prompt.")
		assert.deepEqual(
			parts.flatMap((part) => (part.type === "image_url" ? [part.image_url.url] : [])),
			["data:image/png;base64," + managedVisionInput.data],
		)
	}
	const user =
		parts === undefined
			? content
			: parts
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.find((text) => text.startsWith(`<${wrapper}>`))
	const opening = `<${wrapper}>\n`
	assert.ok(
		typeof user === "string" && user.startsWith(opening),
		"Expected the managed user prompt.",
	)
	const end = user.indexOf(`\n</${wrapper}>`, opening.length)
	assert.ok(end !== -1, "Expected the managed user prompt's closing tag.")
	assert.deepEqual(decodeObject(user.slice(opening.length, end)), {
		history: [],
		task,
		completed_tool_calls: completed,
	})
}
