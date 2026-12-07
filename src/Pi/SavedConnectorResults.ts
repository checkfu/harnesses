import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai"
import {
	LEGACY_DISCLOSURE_UNAVAILABLE,
	legacyConnectorName,
} from "../Harness/LegacyConnectorDiscovery.ts"
import type { LegacyConnectorDiscovery } from "../Harness/LegacyConnectorDiscovery.ts"

export type SavedConnectorResultProjection = (
	message: ToolResultMessage,
	call: ToolCall | undefined,
	signal?: AbortSignal,
) => Promise<ToolResultMessage>

export const savedConnectorDiscoveryOf = (
	message: ToolResultMessage,
): LegacyConnectorDiscovery | undefined => {
	const discovery = legacyConnectorName(message.toolName)
	const [content] = message.content
	const { details } = message
	// Both legacy reads saved a JSON result and their native loader's list of tool names.
	return discovery !== undefined &&
		!message.isError &&
		content?.type === "text" &&
		content.text.startsWith(discovery === "search" ? '{"items":' : '{"name":') &&
		typeof details === "object" &&
		details !== null &&
		"loaded" in details &&
		Array.isArray(details.loaded)
		? discovery
		: undefined
}

export const projectSavedConnectorResult = async (
	message: ToolResultMessage,
	call: ToolCall | undefined,
	read: (call: ToolCall, name: LegacyConnectorDiscovery) => Promise<string | undefined>,
): Promise<ToolResultMessage> => {
	const discovery = savedConnectorDiscoveryOf(message)
	const [content] = message.content
	if (discovery === undefined) {
		return message
	}
	if (
		call?.id === message.toolCallId &&
		call.name === message.toolName &&
		message.content.length === 1 &&
		content?.type === "text" &&
		(await read(call, discovery)) === content.text
	) {
		return message
	}
	return {
		role: "toolResult",
		toolCallId: message.toolCallId,
		toolName: message.toolName,
		content: [{ type: "text", text: LEGACY_DISCLOSURE_UNAVAILABLE }],
		isError: true,
		timestamp: message.timestamp,
	}
}

export const withholdSavedConnectorResult: SavedConnectorResultProjection = (message, call) =>
	projectSavedConnectorResult(message, call, async () => undefined)

export const projectSavedConnectorMessages = async (
	messages: ReadonlyArray<Message>,
	project: SavedConnectorResultProjection,
	signal?: AbortSignal,
): Promise<ReadonlyArray<Message>> => {
	// One admitted input starts the pending turn. Earlier history is already published.
	const first = messages.findLastIndex(({ role }) => role === "user") + 1
	const calls = new Map<string, ToolCall>()
	const result = messages.slice(0, first)
	for (const message of messages.slice(first)) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall" && legacyConnectorName(block.name) !== undefined) {
					calls.set(block.id, block)
				}
			}
		}
		result.push(
			message.role === "toolResult" && legacyConnectorName(message.toolName) !== undefined
				? await project(message, calls.get(message.toolCallId), signal)
				: message,
		)
	}
	return result
}
