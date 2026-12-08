import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../src/Protocol/SessionFields.ts"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { expect, it, vi } from "vitest"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import { openCodeImageFingerprint } from "../src/Harness/OpenCodeImageResults.ts"
import {
	openCodeToolContent,
	openCodeToolPauses,
	recoverOpenCodeTools,
} from "../src/Harness/OpenCodeToolPauses.ts"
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

it("restores the original receipt when newer tools or a new turn follow it", async () => {
	const original = {
		type: "tool-result" as const,
		id: "provider-1",
		name: "lookup",
		result: { type: "error" as const, value: { error: { type: "aborted" }, content: [] } },
	}
	const sibling = {
		type: "tool-result" as const,
		id: "provider-2",
		name: "read",
		result: { type: "text" as const, value: "Finished." },
	}
	const input = { report: "quarterly" }
	const messages: SessionRequest["messages"] = [
		{ role: "user", id: "msg_turn-1", content: [{ type: "text", text: "Read the report." }] },
		{
			role: "assistant",
			id: "assistant-1",
			content: [
				{ type: "tool-call", id: original.id, name: original.name, input },
				{ type: "tool-call", id: sibling.id, name: sibling.name, input: {} },
			],
		},
		{ role: "tool", content: [original] },
		{ role: "tool", content: [sibling] },
	]
	const result = {
		kind: "result" as const,
		result: { isError: true, content: [{ type: "text" as const, text: "May have run." }] },
	}
	const recover = vi.fn(async () => result)
	const owner = (id: string | undefined) => id
	const first = await recoverOpenCodeTools({ messages }, "msg_turn-1", owner, recover)
	expect(first?.assistant).toBe("assistant-1")
	expect(first?.recovered).toEqual(new Map([[original, result]]))
	expect(recover).toHaveBeenCalledExactlyOnceWith("msg_turn-1", {
		id: "assistant-1:provider-1",
		name: "lookup",
		arguments: input,
	})
	const newer = { ...sibling, id: "provider-3" }
	messages.push(
		{
			role: "assistant",
			id: "assistant-2",
			content: [{ type: "tool-call", id: newer.id, name: newer.name, input: {} }],
		},
		{ role: "tool", content: [newer] },
	)
	const continued = await recoverOpenCodeTools({ messages }, "msg_turn-1", owner, recover)
	expect(continued?.assistant).toBeUndefined()
	expect(continued?.recovered).toEqual(new Map([[original, result]]))
	messages.push({
		role: "user",
		id: "msg_turn-2",
		content: [{ type: "text", text: "What happened?" }],
	})
	const following = await recoverOpenCodeTools({ messages }, "msg_turn-2", owner, recover)
	expect(following?.assistant).toBeUndefined()
	expect(following?.recovered).toEqual(new Map([[original, result]]))
})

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
		expect(errors).toEqual(
			image && isError
				? [
						await openCodeImageFingerprint("provider_call", [
							{ type: "text", text: expected },
							{ type: "file", mime: "image/png", uri: "data:image/png;base64,iVBORw==" },
						]),
					]
				: undefined,
		)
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
