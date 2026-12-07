import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../src/Protocol/SessionFields.ts"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { expect, it, vi } from "vitest"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import { openCodeImageFingerprint } from "../src/Harness/OpenCodeImageResults.ts"
import { openCodeToolContent, openCodeToolPauses } from "../src/Harness/OpenCodeToolPauses.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

const turn: HarnessTurnRequest = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	text: "Read the report.",
	system: null,
	provider: "fixture",
	modelId: "fixture-model",
	unpublishedOperationIds: [],
}

it.each([
	{ truncated: false, image: false, isError: false },
	{ truncated: true, image: false, isError: true },
	{ truncated: false, image: true, isError: false },
	{ truncated: true, image: true, isError: false },
	{ truncated: true, image: true, isError: true },
])(
	"restores an OpenCode tool result with truncated=$truncated, image=$image, error=$isError",
	async ({ truncated, image, isError }) => {
		const text = "x".repeat(MAX_TOOL_RESULT_TEXT_LENGTH)
		const markerText = "\n[Tool result truncated.]"
		const expected = truncated ? text.slice(0, -markerText.length) + markerText : text
		const rows = new Map<string, unknown>()
		const storage = {
			kv: {
				get: <T>(key: string) => rows.get(key) as T | undefined,
				put: (key: string, value: unknown) => {
					rows.set(key, structuredClone(value))
				},
			},
			transactionSync: <T>(transaction: () => T) => transaction(),
		}
		const execute = vi.fn<HarnessToolHost["call"]>(async () => ({
			kind: "result",
			result: {
				content: [
					{ type: "text", text },
					...(image ? [{ type: "image" as const, mimeType: "image/png", data: "iVBORw==" }] : []),
				],
				isError,
			},
			...(truncated ? { truncated: true } : {}),
		}))
		const tools = { list: async () => [], call: execute }
		const open = () => openCodeToolPauses(storage, tools)
		const started = open()
		const stop = vi.fn(async () => true)
		const signal = new AbortController().signal
		await started.prepare(turn, signal, stop)
		const call = { id: "native-message:provider.call", name: "lookup", arguments: {} }
		const marker = started.record(turn.operationId, "provider.call", call, {
			awaits: "confirmation",
			tool_use_id: "tu_1_1",
			name: call.name,
			mcp_server_name: "reporting",
			input: call.arguments,
		})
		started.park(turn.operationId, [marker], undefined)
		await open().prepare(turn, signal, stop)
		const modelRequest: Pick<SessionRequest, "messages"> = {
			messages: [
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							id: "provider.call",
							name: call.name,
							result: { type: "text", value: marker },
						},
					],
				},
			],
		}
		const recovered = open()
		const errors = await recovered.protect(modelRequest)
		expect(errors).toEqual(image && isError ? [await openCodeImageFingerprint("provider_call", [
			{ type: "text", text: expected },
			{ type: "file", mime: "image/png", uri: "data:image/png;base64,iVBORw==" },
		])] : undefined)
		expect(modelRequest.messages[0]?.content[0]).toEqual({
			type: "tool-result",
			id: "provider.call",
			name: call.name,
			result: image
				? {
						type: "content",
						value: [
							{ type: "text", text: expected },
							{ type: "file", mime: "image/png", uri: "data:image/png;base64,iVBORw==" },
						],
					}
				: { type: isError ? "error" : "text", value: expected },
		})
		await open().prepare(turn, signal, stop)
		expect(execute).toHaveBeenCalledExactlyOnceWith(turn, call, signal)
	},
)

it("keeps inline image captions in order in OpenCode", () => {
	const before = { type: "text", text: "Before chart." } as const
	const after = { type: "text", text: "After chart." } as const
	const image = { type: "image", mimeType: "image/png", data: "iVBORw==" } as const
	expect(openCodeToolContent({ content: [before, image, after], isError: false })).toEqual([
		before,
		{ type: "file", mime: "image/png", uri: "data:image/png;base64,iVBORw==" },
		after,
	])
})
