import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import type { McpCallOutcome, McpContent } from "../Pi/PiMcpTypes.ts"
import { looksLikeJson } from "../Pi/PiToolText.ts"
import { MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import type { TextBlock } from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { toolResultFilePath } from "../Workspace/ToolResultFiles.ts"
import type { ToolResultFile } from "../Workspace/ToolResultFiles.ts"
import { MAX_INLINE_IMAGE_BYTES } from "../Workspace/Tools.ts"

const imageNames = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/gif", "gif"],
	["image/webp", "webp"],
])
const maxImages = 16
const inlineJsonChars = 4096
const encoder = new TextEncoder()

type McpResult = Extract<McpCallOutcome, { readonly ok: true }>

export interface PublishedToolResult {
	readonly content: ReadonlyArray<TextBlock>
	readonly truncated?: true
}

export const publishedMcpResult = (outcome: McpResult): PublishedToolResult => {
	const blocks = outcome.content.map((part) =>
		part.type === "text" ? part.text : `[${part.mimeType} image]`,
	)
	const json =
		outcome.structuredContent === undefined ? undefined : JSON.stringify(outcome.structuredContent)
	const texts =
		json !== undefined && !outcome.content.some((part) => part.type === "text")
			? [json, ...blocks]
			: blocks
	let room = MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH
	let truncated = outcome.content.some((part) => part.type === "image")
	const content: Array<TextBlock> = []
	for (const text of texts) {
		const kept = truncateText(text, room)
		truncated ||= kept.length < text.length
		room -= kept.length
		if (kept.length > 0) {
			content.push({ type: "text", text: kept })
		}
	}
	return { content, ...(truncated ? { truncated: true as const } : {}) }
}

export const prepareMcpToolResult = async (
	outcome: McpResult,
	origin: { readonly turn: number; readonly taskId: number },
	save: (files: ReadonlyArray<ToolResultFile>) => Promise<boolean>,
	inlineImages: boolean,
	fits: (text: string) => boolean,
) => {
	const content: Array<McpContent> = []
	const files: Array<ToolResultFile> = []
	let omitted = 0
	for (const [index, part] of outcome.content.entries()) {
		if (part.type === "text") {
			content.push(part)
			continue
		}
		const extension = imageNames.get(part.mimeType)
		const decoded = Base64.decode(part.data)
		if (
			extension !== undefined &&
			Result.isSuccess(decoded) &&
			decoded.success.byteLength <= MAX_INLINE_IMAGE_BYTES &&
			files.length < maxImages
		) {
			files.push({ name: `${index + 1}.${extension}`, content: decoded.success })
			if (inlineImages) {
				content.push(part)
			}
		} else {
			omitted++
		}
	}
	const text = content.filter((part) => part.type === "text")
	const json =
		outcome.structuredContent === undefined ? undefined : JSON.stringify(outcome.structuredContent)
	const inline =
		json !== undefined && json.length <= inlineJsonChars && !text.some((part) => part.text === json)
	if (json !== undefined && json.length > inlineJsonChars) {
		files.push({ name: "structured.json", content: json })
	}
	const joined = text.map((part) => part.text).join("\n")
	const whole =
		text.length === 0 || fits(joined)
			? undefined
			: { name: looksLikeJson(joined) ? "content.json" : "content.txt", content: joined }
	if (whole !== undefined) {
		files.push(whole)
	}
	const saved = files.length === 0 || (await save(files))
	const pathOf = (name: string) => toolResultFilePath(origin.turn, origin.taskId, name)
	const references = saved
		? files.map(({ name }) =>
				name === whole?.name
					? `Full tool result (${encoder.encode(joined).byteLength} bytes): ${pathOf(name)}`
					: name === "structured.json"
						? `Structured tool result: ${pathOf(name)}`
						: `Tool result image: ${pathOf(name)}`,
			)
		: ["The tool result files could not be saved in the workspace."]
	const preface = [
		...references,
		...(omitted === 0 ? [] : [`[${omitted} tool result images exceeded the supported limits.]`]),
		...(inline ? [text.length === 0 ? json : `Structured tool result: ${json}`] : []),
	]
	return {
		preface: preface.map((text): TextBlock => ({ type: "text", text })),
		content: saved ? content : text,
		isError: outcome.isError || !saved,
		...(saved && whole !== undefined ? { full: pathOf(whole.name) } : {}),
		...(omitted > 0 || !saved ? { truncated: true as const } : {}),
	}
}
