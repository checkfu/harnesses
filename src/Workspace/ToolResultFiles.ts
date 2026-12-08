const TOOL_RESULT_FILES_PATH = "/workspace/.checkfu/tool-results"

export interface ToolResultFile {
	readonly name: string
	readonly content: string | Uint8Array
}

export const toolResultFilePath = (turn: number, taskId: number, name: string) =>
	`${TOOL_RESULT_FILES_PATH}/${turn}/${taskId}/${name}`
