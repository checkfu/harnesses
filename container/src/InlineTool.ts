import * as Schema from "effect/Schema"
import { NativeInlineToolResponse } from "../../src/Protocol/Native.ts"
import type { NativeInlineToolRequest } from "../../src/Protocol/Native.ts"

const decodeInlineResponse = Schema.decodeUnknownSync(
	Schema.fromJsonString(NativeInlineToolResponse),
	{ onExcessProperty: "error" },
)

export interface InlineToolRelay {
	readonly origin: string
	readonly token: string
}

export const executeInlineCheckfuTool = async (
	relay: InlineToolRelay,
	call: NativeInlineToolRequest,
	signal: AbortSignal,
): Promise<typeof NativeInlineToolResponse.Type> => {
	const response = await fetch(new URL("/checkfu-tool", relay.origin), {
		method: "POST",
		headers: {
			authorization: `Bearer ${relay.token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(call),
		redirect: "error",
		signal,
	})
	if (response.status === 404) {
		return { kind: "paused" }
	}
	if (!response.ok) {
		throw new Error(`Checkfu inline tool request failed with status ${response.status}.`)
	}
	return decodeInlineResponse(await response.text())
}
