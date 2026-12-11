import type { ConversationId, ToolRegistration } from "@earendil-works/pi-durable"

// Pi brands its ids without constructors and reads only the name of a filtered tool.
export const conversationIdOf = (id: number): ConversationId => id as ConversationId

export const filteredTool = (name: string): ToolRegistration =>
	({ name }) as unknown as ToolRegistration
