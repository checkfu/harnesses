import type { OpenCodeHarness } from "agents/harness/opencode"
import type { SessionRequestOptions } from "@opencode/plugin/promise/session"
import { describe, expect, it } from "vitest"
import { watchOpenCodePreviews } from "../src/Harness/OpenCodePreviews.ts"
import {
	applyOpenCodeThinkingOptions,
	openCodeThinkingOptions,
} from "../src/Harness/OpenCodeThinking.ts"
import { makeTurnPreviews } from "../src/Harness/TurnPreviews.ts"
import type { PreviewPacket } from "../src/Harness/TurnPreviews.ts"

describe("openCodeThinkingOptions", () => {
	it("enables adaptive summarized thinking and clamps xhigh on Claude 4.6 models", () => {
		expect(openCodeThinkingOptions("claude-sonnet-4-6", "high", 32_000)).toEqual({
			thinking: { type: "adaptive", display: "summarized" },
			effort: "high",
		})
		expect(openCodeThinkingOptions("claude-sonnet-4-6", "xhigh", 32_000)).toEqual({
			thinking: { type: "adaptive", display: "summarized" },
			effort: "high",
		})
		expect(openCodeThinkingOptions("claude-opus-4-6", "max", 32_000)).toEqual({
			thinking: { type: "adaptive", display: "summarized" },
			effort: "max",
		})
		expect(openCodeThinkingOptions("anthropic/claude-opus-4.6", "xhigh", 32_000)).toEqual({
			thinking: { type: "adaptive", display: "summarized" },
			effort: "high",
		})
	})

	it("preserves full effort levels on Claude 4.7+ and Claude 5 models", () => {
		for (const model of [
			"claude-opus-4-7",
			"claude-opus-4-8",
			"claude-sonnet-5-5",
			"claude-fable-5",
		]) {
			expect(openCodeThinkingOptions(model, "xhigh", 32_000)).toEqual({
				thinking: { type: "adaptive", display: "summarized" },
				effort: "xhigh",
			})
			expect(openCodeThinkingOptions(model, "max", 32_000)).toEqual({
				thinking: { type: "adaptive", display: "summarized" },
				effort: "max",
			})
		}
	})

	it("uses manual budget thinking and omits unsupported output_config.effort on Claude 3.7 and 4.0-4.5 models", () => {
		expect(openCodeThinkingOptions("claude-sonnet-4-5-20250929", "medium", 32_000)).toEqual({
			thinking: { type: "enabled", budgetTokens: 8192 },
		})
		expect(openCodeThinkingOptions("claude-haiku-4-5-20251001", "low", 32_000)).toEqual({
			thinking: { type: "enabled", budgetTokens: 2048 },
		})
		expect(openCodeThinkingOptions("claude-3-7-sonnet-20250219", "high", 8192)).toEqual({
			thinking: { type: "enabled", budgetTokens: 8191 },
		})
		expect(openCodeThinkingOptions("claude-opus-4-5-20251101", "max", 32_000)).toEqual({
			thinking: { type: "enabled", budgetTokens: 31_999 },
			effort: "high",
		})
		expect(openCodeThinkingOptions("claude-sonnet-4-5", "high", 1024)).toEqual({})
	})

	it("omits thinking and effort on pre-3.7 Claude models", () => {
		expect(openCodeThinkingOptions("claude-3-5-sonnet-20241022", "high", 8192)).toEqual({})
		expect(openCodeThinkingOptions("claude-3-opus-20240229", "low", 4096)).toEqual({})
	})

	it("leaves options unchanged when effort is undefined and strips unsupported keys when effort is set", () => {
		const options: SessionRequestOptions = {}
		applyOpenCodeThinkingOptions(options, "claude-sonnet-4-6", undefined, 32_000)
		expect(options).toEqual({})

		const stale: SessionRequestOptions = {
			thinking: { type: "adaptive" },
			effort: "xhigh",
		}
		applyOpenCodeThinkingOptions(stale, "claude-3-5-sonnet-20241022", "high", 8192)
		expect(stale).toEqual({})

		const manual: SessionRequestOptions = { effort: "xhigh" }
		applyOpenCodeThinkingOptions(manual, "claude-sonnet-4-5-20250929", "high", 32_000)
		expect(manual).toEqual({ thinking: { type: "enabled", budgetTokens: 16_384 } })
	})
})

describe("watchOpenCodePreviews", () => {
	it("emits live agent.thinking and agent.message preview packets for the active turn", async () => {
		const session = "sess_00000000000000000000000000000000"
		const sessionID = "ses_opencode_1"
		const inputId = "msg_turn-1"
		const packets: Array<PreviewPacket> = []
		const previews = makeTurnPreviews(session, (packet) => packets.push(packet))
		const controller = new AbortController()
		const closePreview = previews.start("turn:1", 1, 1, controller.signal)
		const events = [
			{ type: "server.connected", data: {} },
			{
				type: "session.inbox.delivered",
				data: { sessionID, inboxID: inputId },
			},
			{
				type: "session.step.started",
				data: { sessionID, started: 1000, assistantMessageID: "msg_assistant_1" },
			},
			{
				type: "session.reasoning.delta",
				data: {
					sessionID,
					assistantMessageID: "msg_assistant_1",
					delta: "Checking the constraints.",
				},
			},
			{
				type: "session.text.delta",
				data: {
					sessionID,
					assistantMessageID: "msg_assistant_1",
					ordinal: 0,
					delta: "Here is the answer.",
				},
			},
			{
				type: "session.execution.succeeded",
				data: { sessionID },
			},
		]
		let finishStream!: () => void
		const streamDone = new Promise<void>((resolve) => {
			finishStream = resolve
		})
		const harnessLike = {
			use: <A>(action: (client: unknown) => Promise<A>) =>
				action({
					events: {
						subscribe: () =>
							(async function* () {
								try {
									for (const event of events) {
										yield event
									}
								} finally {
									finishStream()
								}
							})(),
					},
				}),
		} as unknown as OpenCodeHarness
		try {
			await watchOpenCodePreviews(
				harnessLike,
				sessionID,
				inputId,
				(timestamp) => previews.response("turn:1", timestamp),
				controller.signal,
			)
			await streamDone
		} finally {
			controller.abort()
			closePreview()
		}
		expect(
			packets.some(
				(packet) =>
					packet.event.type === "event_start" && packet.event.event.type === "agent.thinking",
			),
		).toBe(true)
		expect(
			packets.some(
				(packet) =>
					packet.event.type === "event_delta" &&
					packet.event.delta.content.text === "Here is the answer.",
			),
		).toBe(true)
	})
})
