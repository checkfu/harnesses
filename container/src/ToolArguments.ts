import type * as Schema from "effect/Schema"
import { MAX_TOOL_INPUT_JSON_LENGTH } from "../../src/Protocol/Limits.ts"

export const toolArgumentRefusal = (
	name: string,
	arguments_: Schema.JsonObject,
): string | undefined =>
	JSON.stringify(arguments_).length > MAX_TOOL_INPUT_JSON_LENGTH
		? `The arguments to ${name} are over ${MAX_TOOL_INPUT_JSON_LENGTH} characters. Send a shorter call.`
		: undefined
