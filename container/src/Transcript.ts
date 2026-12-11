import type { SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk"
import * as Schema from "effect/Schema"
import {
	NativeTranscriptAppend,
	NativeTranscriptKey,
	NativeTranscriptLoad,
} from "../../src/Protocol/Native.ts"
import { fetchIdempotentCallback } from "./RelayRetry.ts"

const encodeAppend = Schema.encodeSync(Schema.fromJsonString(NativeTranscriptAppend))
const encodeKey = Schema.encodeSync(Schema.fromJsonString(NativeTranscriptKey))
const decodeRows = Schema.decodeUnknownSync(NativeTranscriptLoad)
const decodeEntry = Schema.decodeUnknownSync(Schema.JsonObject)
const decodeHead = Schema.decodeUnknownSync(
	Schema.Struct({
		type: Schema.String,
		uuid: Schema.optionalKey(Schema.String),
		timestamp: Schema.optionalKey(Schema.String),
	}),
)

export const remoteTranscript = (
	origin: string,
	token: string,
	signal: AbortSignal,
): SessionStore => {
	const request = async (path: string, body: string) => {
		const response = await fetchIdempotentCallback(
			new URL(path, origin),
			{
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body,
				redirect: "error",
			},
			signal,
		)
		if (!response.ok) {
			await response.body?.cancel()
			throw new Error("The Checkfu transcript store refused the request.")
		}
		return response
	}
	return {
		append: async (key, entries) => {
			const response = await request(
				"/transcript/append",
				encodeAppend({ key, entries: entries.map((entry) => decodeEntry(entry)) }),
			)
			await response.body?.cancel()
		},
		load: async (key) => {
			const response = await request("/transcript/load", encodeKey(key))
			const rows = decodeRows(await response.json())
			return rows?.map((row): SessionStoreEntry => Object.assign({}, row, decodeHead(row))) ?? null
		},
	}
}
