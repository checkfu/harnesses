export const MAX_MODEL_OUTPUT_TOKENS = 32_000
export const MAX_MESSAGE_TEXT_LENGTH = 16_384
export const MAX_TOOL_CALLS_PER_TURN = 64
export const MAX_TOOL_INPUT_JSON_LENGTH = 16_384
export const MAX_TOOL_RESULT_TEXT_LENGTH = 16_384
export const MAX_QUERY_INTEGER = 999_999_999_999_999

const encoder = new TextEncoder()

export const toolDeclarationsExceedBudget = (declarations: ReadonlyArray<unknown>): boolean => {
	let bytes = 2
	for (const declaration of declarations) {
		bytes += encoder.encode(JSON.stringify(declaration)).byteLength + 1
		if (bytes > 32 * 1024) {
			return true
		}
	}
	return false
}
