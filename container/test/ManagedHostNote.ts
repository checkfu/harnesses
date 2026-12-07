import assert from "node:assert/strict"
import * as Schema from "effect/Schema"
import { hostNoteResult } from "../../test/standalone/conformance/host-tool-result.ts"

const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

export const decodeChatRequest = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({
		messages: Schema.Array(Schema.Struct({
			role: Schema.String,
			content: Schema.optionalKey(Schema.Unknown),
		})),
		tools: Schema.Array(Schema.Struct({
			type: Schema.String,
			function: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
		})),
	})),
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
) => {
	const user = request.messages.findLast(({ role }) => role === "user")?.content
	const opening = `<${wrapper}>\n`
	assert.ok(typeof user === "string" && user.startsWith(opening), "Expected the managed user prompt.")
	const end = user.indexOf(`\n</${wrapper}>`, opening.length)
	assert.ok(end !== -1, "Expected the managed user prompt's closing tag.")
	assert.deepEqual(decodeObject(user.slice(opening.length, end)), {
		history: [],
		task,
		completed_tool_calls: completed,
	})
}
