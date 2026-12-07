import type { PiTool, PiToolCall, PiToolResult } from "@cloudflare/computer/tools/pi-ai"
import * as Schema from "effect/Schema"

export type WorkspaceTool = PiTool & {
	/** Opt in for workspace operations that leave shared state unchanged. */
	readonly parallel?: true
}
export type WorkspaceToolCall = Required<PiToolCall>
export type WorkspaceToolResult = Pick<PiToolResult, "content" | "isError">

export const toolParameters = (argumentsSchema: Schema.Constraint): WorkspaceTool["parameters"] => {
	const { schema, definitions } = Schema.toJsonSchemaDocument(argumentsSchema, {
		onExcessProperty: "error",
		referencePolicy: () => undefined,
	})
	if (Object.keys(definitions).length !== 0 || schema.type !== "object") {
		throw new Error("Workspace tool arguments must produce a self-contained object schema.")
	}
	return { ...schema, type: "object" }
}

export const MAX_INLINE_IMAGE_BYTES = 1024 * 1024

const RESULT_BYTES = 50 * 1024
const RESULT_LINES = 2000

export const COMMAND_OUTPUT_BYTES = RESULT_BYTES - 2 * 1024
export const COMMAND_OUTPUT_LINES = RESULT_LINES - 10

export const READ_PAGE_BYTES = 48 * 1024
const READ_RESULT_BYTES = READ_PAGE_BYTES * 6 + 4 * 1024

const DIFF_BYTES = 12 * 1024

export const WORKSPACE_TOOL_OPTIONS = {
	edit: { maxDiffBytes: DIFF_BYTES },
	read: {
		maxModelBytes: MAX_INLINE_IMAGE_BYTES,
		maxBytes: READ_PAGE_BYTES,
		maxLines: RESULT_LINES,
		lineTruncation: { chars: 2000 },
	},
} as const

export const workspaceOutputLimits = (tool: string) =>
	({
		maxBytes: tool === "read" ? READ_RESULT_BYTES : RESULT_BYTES,
		maxLines: RESULT_LINES,
	}) as const
