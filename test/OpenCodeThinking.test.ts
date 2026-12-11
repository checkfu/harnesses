import { DatabaseSync } from "node:sqlite"
import { Model, Provider } from "@opencode/plugin"
import { OpenCodeWorkerd } from "@opencode/sdk/workerd"
import type { OpenCodeHarness, OpenCodeSessionId } from "agents/harness/opencode"
import { describe, expect, it, vi } from "vitest"
import { watchOpenCodePreviews } from "../src/Harness/OpenCodePreviews.ts"
import {
	applyOpenCodeThinkingOptions,
	openCodeThinkingOptions,
} from "../src/Harness/OpenCodeThinking.ts"
import { makeTurnPreviews } from "../src/Harness/TurnPreviews.ts"
import type { PreviewPacket } from "../src/Harness/TurnPreviews.ts"
import type { AgentEffort } from "../src/Protocol/ModelEffort.ts"

const anthropicThinkingStream = (model: string, thinking: string, text: string) =>
	new Response(
		[
			`event: message_start\ndata: ${JSON.stringify({
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 19, output_tokens: 0 },
				},
			})}`,
			'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
			`event: content_block_delta\ndata: ${JSON.stringify({
				type: "content_block_delta",
				index: 0,
				delta: { type: "thinking_delta", thinking },
			})}`,
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_fixture"}}',
			'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
			'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
			`event: content_block_delta\ndata: ${JSON.stringify({
				type: "content_block_delta",
				index: 1,
				delta: { type: "text_delta", text },
			})}`,
			'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
			'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":7}}',
			'event: message_stop\ndata: {"type":"message_stop"}',
		].join("\n\n") + "\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	)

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
			thinking: { type: "enabled", budgetTokens: 8_192 },
		})
		expect(openCodeThinkingOptions("claude-haiku-4-5-20251001", "low", 32_000)).toEqual({
			thinking: { type: "enabled", budgetTokens: 2_048 },
		})
		expect(openCodeThinkingOptions("claude-3-7-sonnet-20250219", "high", 8_192)).toEqual({
			thinking: { type: "enabled", budgetTokens: 8_191 },
		})
		expect(openCodeThinkingOptions("claude-opus-4-5-20251101", "max", 32_000)).toEqual({
			thinking: { type: "enabled", budgetTokens: 31_999 },
			effort: "high",
		})
		expect(openCodeThinkingOptions("claude-sonnet-4-5", "high", 1_024)).toEqual({})
	})

	it("omits thinking and effort on pre-3.7 Claude models", () => {
		expect(openCodeThinkingOptions("claude-3-5-sonnet-20241022", "high", 8_192)).toEqual({})
		expect(openCodeThinkingOptions("claude-3-opus-20240229", "low", 4_096)).toEqual({})
	})

	it("leaves options unchanged when effort is undefined and strips unsupported keys when effort is set", () => {
		const options: Record<string, unknown> = {}
		applyOpenCodeThinkingOptions(options, "claude-sonnet-4-6", undefined, 32_000)
		expect(options).toEqual({})

		const stale: Record<string, unknown> = {
			thinking: { type: "adaptive" },
			effort: "xhigh",
		}
		applyOpenCodeThinkingOptions(stale, "claude-3-5-sonnet-20241022", "high", 8_192)
		expect(stale).toEqual({})

		const manual: Record<string, unknown> = { effort: "xhigh" }
		applyOpenCodeThinkingOptions(manual, "claude-sonnet-4-5-20250929", "high", 32_000)
		expect(manual).toEqual({ thinking: { type: "enabled", budgetTokens: 16_384 } })
	})
})

const makeWorkerdStorage = () => {
	const db = new DatabaseSync(":memory:")
	const storage: Parameters<typeof OpenCodeWorkerd.create>[0]["storage"] = {
		sql: {
			exec: (query, ...bindings) => {
				const stmt = db.prepare(query)
				const params = bindings.map((value) =>
					value instanceof ArrayBuffer
						? new Uint8Array(value)
						: (value as string | number | Uint8Array | null),
				)
				const columnNames = stmt.columns().map(({ name }) => name)
				const rows =
					columnNames.length > 0
						? (stmt.all(...params) as Array<Record<string, ArrayBuffer | string | number | null>>)
						: (stmt.run(...params), [])
				return {
					columnNames,
					*raw() {
						for (const row of rows) {
							yield columnNames.map((name) => row[name] ?? null)
						}
					},
					toArray: () => rows,
				}
			},
		},
		transaction: async (closure) => {
			db.exec("BEGIN")
			let rolledBack = false
			try {
				const value = await closure({
					rollback: () => {
						if (!rolledBack) {
							rolledBack = true
							db.exec("ROLLBACK")
						}
					},
				})
				if (!rolledBack) db.exec("COMMIT")
				return value
			} catch (error) {
				if (!rolledBack) db.exec("ROLLBACK")
				throw error
			}
		},
		transactionSync: (closure) => {
			db.exec("BEGIN")
			try {
				const value = closure()
				db.exec("COMMIT")
				return value
			} catch (error) {
				db.exec("ROLLBACK")
				throw error
			}
		},
		setAlarm: async () => {},
	}
	return { db, storage }
}

const runOpenCodeRound = async (options: {
	readonly modelId: string
	readonly effort?: AgentEffort
	readonly outputLimit: number
	readonly thinking: string
	readonly reply: string
}) => {
	const providerID = Provider.ID.make("checkfu")
	const modelID = Model.ID.make(options.modelId)
	const payloads: Array<Record<string, unknown>> = []
	const packets: Array<PreviewPacket> = []
	const session = "sess_00000000000000000000000000000000"
	const previews = makeTurnPreviews(session, (packet) => packets.push(packet))
	const signal = AbortSignal.timeout(15_000)
	const closePreview = previews.start("turn:1", 1, 1, signal)
	const { db, storage } = makeWorkerdStorage()
	const sdk = await OpenCodeWorkerd.create({
		storage,
		models: { fetch: false, snapshot: false },
		fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init)
			payloads.push(JSON.parse(await req.text()) as Record<string, unknown>)
			return anthropicThinkingStream(options.modelId, options.thinking, options.reply)
		}),
		config: {
			default_agent: "build",
			compaction: { background: false },
			agents: {
				build: { system: "" },
				plan: { disabled: true },
				general: { disabled: true },
				explore: { disabled: true },
				title: { disabled: true },
			},
			providers: {
				lmstudio: { settings: { baseURL: "" } },
				ollama: { settings: { baseURL: "" } },
				vllm: { settings: { baseURL: "" } },
			},
			permissions: [{ action: "execute", resource: "*", effect: "deny" }],
		},
		plugins: [
			{
				id: "checkfu.provider",
				setup: async (context) => {
					await context.provider.transform((editor) => {
						editor.add({
							info: {
								id: providerID,
								name: "Managed provider",
								activation: "enabled",
								package: "@opencode/ai/providers/anthropic",
								settings: {
									baseURL: "https://api.anthropic.com/v1",
									apiKey: "fixture-key",
								},
							},
							models: [
								{
									...Model.Info.default(providerID, modelID),
									package: "@opencode/ai/providers/anthropic",
									limit: {
										context: 128_000,
										output: options.outputLimit,
									},
								},
							],
						})
					})
				},
			},
			{
				id: "checkfu.thinking",
				setup: async (context) => {
					await context.session.hook("context", async (request) => {
						applyOpenCodeThinkingOptions(
							request.options,
							options.modelId,
							options.effort,
							options.outputLimit,
						)
					})
				},
			},
		],
	})
	const previewController = new AbortController()
	const watcherController = new AbortController()
	let watchDone: Promise<void> | undefined
	try {
		const created = await sdk.sessions.create({
			title: "thinking-test",
			model: { providerID, id: modelID },
		})
		const inputId = "msg_turn-1"
		const harnessLike = {
			use: <A>(action: (client: typeof sdk) => Promise<A>) => action(sdk),
		} as unknown as OpenCodeHarness
		const attached = watchOpenCodePreviews(
			harnessLike,
			created.id as unknown as OpenCodeSessionId,
			inputId,
			(timestamp) => previews.response("turn:1", timestamp),
			AbortSignal.any([signal, previewController.signal]),
		)
		const settled = Promise.withResolvers<void>()
		watchDone = (async () => {
			for await (const event of sdk.events.subscribe({
				signal: AbortSignal.any([signal, watcherController.signal]),
			})) {
				if (event.type === "session.execution.succeeded" && event.data.sessionID === created.id) {
					settled.resolve()
					return
				}
				if (event.type === "session.execution.failed" && event.data.sessionID === created.id) {
					settled.reject(new Error(JSON.stringify(event.data)))
					return
				}
			}
		})().catch(() => undefined)
		await Promise.race([
			attached,
			new Promise<void>((resolve) => {
				setTimeout(resolve, 100)
			}),
		])
		await sdk.sessions.prompt({
			sessionID: created.id,
			id: inputId,
			text: "Explain your reasoning.",
		})
		await settled.promise
		watcherController.abort()
		await watchDone
		const listed = await sdk.message.list({
			sessionID: created.id,
			order: "desc",
			limit: 50,
		})
		const reasoningParts: Array<string> = []
		for (const entry of listed.data) {
			if (entry.type === "assistant") {
				for (const part of entry.content) {
					if (part.type === "reasoning" && part.text !== "") {
						reasoningParts.push(part.text)
					}
				}
			}
		}
		return {
			payloads,
			packets,
			thinking: reasoningParts.join("\n\n") || null,
		}
	} finally {
		previewController.abort()
		watcherController.abort()
		await watchDone
		closePreview()
		await sdk.close()
		db.close()
	}
}

describe("OpenCode Anthropic thinking & previews", () => {
	it(
		"sends Anthropic adaptive thinking + clamped effort, emits live agent.thinking preview, and captures final thinking",
		{ timeout: 20_000 },
		async () => {
			const result = await runOpenCodeRound({
				modelId: "claude-sonnet-4-6",
				effort: "xhigh",
				outputLimit: 32_000,
				thinking: "Checking the constraints.",
				reply: "Here is the answer.",
			})
			expect(result.payloads).toHaveLength(1)
			expect(result.payloads[0]?.["thinking"]).toEqual({
				type: "adaptive",
				display: "summarized",
			})
			expect(result.payloads[0]?.["output_config"]).toEqual({ effort: "high" })
			expect(result.thinking).toBe("Checking the constraints.")
			expect(
				result.packets.some(
					(packet) =>
						packet.event.type === "event_start" && packet.event.event.type === "agent.thinking",
				),
			).toBe(true)
		},
	)

	it(
		"sends manual thinking budget without output_config on Claude 4.5 Sonnet",
		{ timeout: 20_000 },
		async () => {
			const result = await runOpenCodeRound({
				modelId: "claude-sonnet-4-5-20250929",
				effort: "medium",
				outputLimit: 32_000,
				thinking: "Manual budget reasoning.",
				reply: "Sonnet 4.5 reply.",
			})
			expect(result.payloads).toHaveLength(1)
			expect(result.payloads[0]?.["thinking"]).toEqual({ type: "enabled", budget_tokens: 8_192 })
			expect(result.payloads[0]?.["output_config"]).toBeUndefined()
			expect(result.thinking).toBe("Manual budget reasoning.")
			expect(
				result.packets.some(
					(packet) =>
						packet.event.type === "event_start" && packet.event.event.type === "agent.thinking",
				),
			).toBe(true)
		},
	)
})
