import * as Schema from "effect/Schema"
import * as Hex from "effect/encoding/Hex"
import type { SessionRequest } from "@opencode/plugin/promise/session"

export type OpenCodeToolResult = Extract<
	SessionRequest["messages"][number],
	{ readonly role: "tool" }
>["content"][number]
type Content = Extract<OpenCodeToolResult["result"], { readonly type: "content" }>["value"]
// Spreading the recursive Schema.JsonObject interface trips the linter's class-instance check.
type JsonFields = Readonly<Record<string, Schema.Json>>
const encoder = new TextEncoder()
const isJsonObject = Schema.is(Schema.JsonObject)
const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => isJsonObject(value)
const isJsonArray = (value: Schema.Json | undefined): value is ReadonlyArray<Schema.Json> =>
	Array.isArray(value)
const fingerprint = async (id: string, parts: ReadonlyArray<ReadonlyArray<string>>) =>
	`${id}:${Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(parts)))))}`

// OpenCode's Anthropic serializer scrubs IDs and lowercases the MIME type.
export const openCodeProviderToolId = (id: string) => id.replaceAll(/[^a-zA-Z0-9_-]/g, "_")

export const openCodeImageFingerprint = (id: string, content: Content) => {
	const parts: Array<Array<string>> = []
	for (const part of content) {
		if (part.type === "text") {
			parts.push(["text", part.text])
			continue
		}
		const prefix = `data:${part.mime};base64,`
		if (!part.mime.toLowerCase().startsWith("image/") || !part.uri.startsWith(prefix)) {
			return undefined
		}
		parts.push(["image", part.mime.toLowerCase(), part.uri.slice(prefix.length)])
	}
	return fingerprint(id, parts)
}

const wireFingerprint = (id: string, content: ReadonlyArray<Schema.Json>) => {
	const parts: Array<Array<string>> = []
	for (const part of content) {
		if (!isObject(part)) {
			return undefined
		}
		if (part["type"] === "text" && typeof part["text"] === "string") {
			parts.push(["text", part["text"]])
			continue
		}
		const source = part["source"]
		if (
			part["type"] !== "image" ||
			!isObject(source) ||
			source["type"] !== "base64" ||
			typeof source["media_type"] !== "string" ||
			typeof source["data"] !== "string"
		) {
			return undefined
		}
		parts.push(["image", source["media_type"], source["data"]])
	}
	return fingerprint(id, parts)
}

export const restoreOpenCodeImageErrors = async (
	messages: Schema.Json | undefined,
	errors: ReadonlyArray<string>,
): Promise<Schema.Json | undefined> => {
	if (errors.length === 0 || !isJsonArray(messages)) {
		return messages
	}
	const expected = new Set(errors)
	const expectedIds = new Set(errors.map((entry) => entry.slice(0, entry.indexOf(":"))))
	const matched = new Set<string>()
	return Promise.all(
		messages.map(async (message): Promise<Schema.Json> => {
			if (!isObject(message) || message["role"] !== "user") {
				return message
			}
			const parts = message["content"]
			if (!isJsonArray(parts)) {
				return message
			}
			const content = await Promise.all(
				parts.map(async (part): Promise<Schema.Json> => {
					if (!isObject(part) || part["type"] !== "tool_result") {
						return part
					}
					const id = part["tool_use_id"]
					const result = part["content"]
					if (!isJsonArray(result) || typeof id !== "string" || !expectedIds.has(id)) {
						return part
					}
					const key = await wireFingerprint(id, result)
					if (key === undefined || !expected.has(key)) {
						return part
					}
					if (matched.has(key)) {
						throw new Error("OpenCode sent ambiguous image tool results.")
					}
					matched.add(key)
					const fields: JsonFields = part
					return { ...fields, is_error: true }
				}),
			)
			const fields: JsonFields = message
			return { ...fields, content }
		}),
	)
}
