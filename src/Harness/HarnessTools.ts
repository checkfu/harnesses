import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import type * as Schema from "effect/Schema"
import type {
	LegacyConnectorDiscovery,
	SavedConnectorDiscovery,
} from "./LegacyConnectorDiscovery.ts"
import type { HarnessImage, HarnessParkedCall, HarnessTurnRequest } from "./TurnContract.ts"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/Tools.ts"
import { TOOL_IMAGE_METADATA_CHARS } from "../Protocol/ImageInput.ts"

export { MAX_HARNESS_TOOL_IMAGE_CHARS } from "../Protocol/ImageInput.ts"

export type HarnessToolDeclaration = WorkspaceTool & {
	readonly outputSchema?: Schema.JsonObject
	readonly structuredOutputOptional?: true
}
export type HarnessToolResult = WorkspaceToolResult & { readonly structuredOutput?: Schema.Json }

export type ProjectLegacyDiscovery = (
	request: HarnessTurnRequest,
	call: WorkspaceToolCall & { readonly arguments: Schema.JsonObject },
	discovery: SavedConnectorDiscovery,
	signal: AbortSignal,
) => Promise<HarnessToolResult | undefined>

export type HarnessToolOutcome =
	| {
			readonly kind: "result"
			readonly result: HarnessToolResult
			readonly truncated?: true
	  }
	| { readonly kind: "paused"; readonly action: HarnessParkedCall }

export type HarnessToolImage = Extract<WorkspaceToolResult["content"][number], { type: "image" }>

export const harnessToolImages = (
	images: ReadonlyArray<HarnessImage> = [],
): Array<HarnessToolImage> =>
	images.map(({ data, media_type }) => ({ type: "image", data, mimeType: media_type }))

export const boundedToolImages = (content: WorkspaceToolResult["content"], room: number) => {
	const retained: Array<HarnessToolImage> = []
	for (const part of content) {
		if (part.type === "image" && part.data.length + TOOL_IMAGE_METADATA_CHARS <= room) {
			retained.push(part)
			room -= part.data.length + TOOL_IMAGE_METADATA_CHARS
		}
	}
	return { retained, room }
}

export const interleaveToolImages = (
	content: WorkspaceToolResult["content"],
	images: ReadonlyArray<HarnessToolImage>,
	textLength = Number.POSITIVE_INFINITY,
): WorkspaceToolResult["content"] => {
	const kept: Array<WorkspaceToolResult["content"][number]> = []
	let text: Array<string> = []
	let textOffset = 0
	let imageIndex = 0
	const flush = () => {
		const joined = text.join("\n")
		if (joined !== "") {
			kept.push({ type: "text", text: joined })
		}
		text = []
	}
	for (const part of content) {
		if (part.type === "text") {
			if (textOffset <= textLength) {
				text.push(truncateText(part.text, textLength - textOffset))
			}
			textOffset += part.text.length + 1
		} else if (part === images[imageIndex]) {
			flush()
			kept.push(part)
			imageIndex++
		}
	}
	flush()
	return kept
}

const truncationNotice = "\n[Tool result truncated.]"

export const modelToolText = (result: WorkspaceToolResult, truncated?: true): string => {
	const text = result.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
	if (truncated !== true) {
		return text
	}
	const limit = Math.max(MAX_TOOL_RESULT_TEXT_LENGTH, text.length)
	return truncateText(text, limit - truncationNotice.length) + truncationNotice
}

export const modelToolContent = (
	result: WorkspaceToolResult,
	truncated?: true,
): WorkspaceToolResult["content"] => {
	if (truncated !== true) {
		return result.content
	}
	const text = modelToolText(result, true)
	const images = result.content.filter((part) => part.type === "image")
	if (images.length === 0) {
		return [{ type: "text", text }]
	}
	const kept = [
		...interleaveToolImages(result.content, images, text.length - truncationNotice.length),
	]
	const index = kept.findLastIndex((part) => part.type === "text")
	const last = kept[index]
	if (last?.type === "text") {
		kept[index] = { type: "text", text: last.text + truncationNotice }
	} else {
		kept.push({ type: "text", text: truncationNotice.slice(1) })
	}
	return kept
}

export interface HarnessToolHost {
	readonly projectLegacyDiscovery?: ProjectLegacyDiscovery
	readonly list: (
		request: HarnessTurnRequest,
		signal?: AbortSignal,
	) => Promise<ReadonlyArray<HarnessToolDeclaration>>
	readonly call: (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall & { readonly legacyDiscovery?: LegacyConnectorDiscovery },
		signal: AbortSignal,
		visibility?: "private",
	) => Promise<HarnessToolOutcome>
}

export const withRepliesOnly = (tools: HarnessToolHost): HarnessToolHost => ({
	...(tools.projectLegacyDiscovery === undefined
		? {}
		: { projectLegacyDiscovery: tools.projectLegacyDiscovery }),
	list: (request, signal) =>
		request.repliesOnly === true ? Promise.resolve([]) : tools.list(request, signal),
	call: (request, call, signal, visibility) =>
		request.repliesOnly === true
			? Promise.resolve({
					kind: "result",
					result: {
						isError: true,
						content: [
							{ type: "text", text: "Checkfu tools are disabled for replies-only Agents." },
						],
					},
				})
			: tools.call(request, call, signal, visibility),
})
