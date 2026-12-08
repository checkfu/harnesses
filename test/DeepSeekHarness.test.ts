import {
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_TOOL_RESULT_TEXT_LENGTH,
} from "../src/Protocol/SessionFields.ts"
import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { openDeepSeek } from "../src/Harness/DeepSeek/DeepSeek.ts"
import { makeDeepSeekReceipts } from "../src/Harness/DeepSeek/RequestUsage.ts"
import { withRepliesOnly } from "../src/Harness/HarnessTools.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import { interruptedTurn } from "../src/Harness/HarnessTurn.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { startScriptedMessagesServer } from "./fixtures/ScriptedMessagesServer.ts"

const decodePrompt = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
			system: Schema.optionalKey(
				Schema.Union([Schema.String, Schema.Array(Schema.Struct({ text: Schema.String }))]),
			),
		}),
	),
)

const first: HarnessTurnRequest = {
	harness: "deepseek",
	operationId: "turn:1",
	turn: 1,
	provider: "deepseek",
	modelId: "deepseek-flash",
	system: null,
	text: "Remember this request.",
	unpublishedOperationIds: [],
}

const isEvent = (value: unknown, type: string) =>
	typeof value === "object" && value !== null && "type" in value && value.type === type

const fixture = async (
	baseUrl: string,
	put: (value: unknown) => void = () => {},
	setAlarm = async () => {},
	sync = async () => {},
	tools: HarnessToolHost = {
		list: async () => [],
		call: async () => ({ kind: "result", result: { content: [], isError: false } }),
	},
	initial = first,
) => {
	const rows = new Map<string, unknown>()
	const storage = {
		kv: {
			get: <T>(key: string) => rows.get(key) as T | undefined,
			put: (key: string, value: unknown) => {
				put(value)
				rows.set(key, structuredClone(value))
			},
			delete: (key: string) => rows.delete(key),
		},
		setAlarm,
		sync,
		list: async <T>() => new Map<string, T>(),
		transactionSync: <T>(transaction: () => T) => transaction(),
	}
	const reopen = () =>
		openDeepSeek({
			ctx: { storage },
			first: initial,
			tools,
			recoverTool: async () => undefined,
			toolLimitReached: () => false,
			apiKey: "fixture",
			baseUrl,
			usage: {
				session: "sess_00000000000000000000000000000001",
				receipts: makeDeepSeekReceipts(storage, { begin: async () => {}, settle: async () => {} }),
			},
		})
	return { driver: await reopen(), reopen, rows }
}

it.each([false, true])(
	"sends matching workspace instructions and tools with repliesOnly=%s",
	async (repliesOnly) => {
		const provider = await startScriptedMessagesServer(() => ({ text: "Finished." }))
		try {
			const system = "Answer briefly and explain how the read tool works if asked."
			const systemContext = "Keep the caller's context in the answer."
			const request: HarnessTurnRequest = {
				...first,
				system,
				systemContext,
				...(repliesOnly ? { repliesOnly: true } : {}),
			}
			const host = withRepliesOnly({
				list: async () => [
					{ name: "read", description: "Read a file.", parameters: { type: "object" } },
				],
				call: async () => {
					throw new Error("The fixture provider should reply without a tool call.")
				},
			})
			const { driver } = await fixture(
				provider.baseUrl,
				undefined,
				undefined,
				undefined,
				host,
				request,
			)
			const { signal } = new AbortController()
			await driver.submit(request, signal)
			await expect(driver.settle(request, signal)).resolves.toMatchObject({ ok: true })
			expect(provider.calls).toHaveLength(1)
			const { body = "" } = provider.calls[0] ?? {}
			const { tools = [], system: raw } = decodePrompt(body)
			const instructions = typeof raw === "string" ? raw : raw?.map(({ text }) => text).join("\n")
			expect(instructions).toContain(system)
			expect(instructions).toContain(systemContext)
			expect(instructions).not.toContain("/mnt/session/outputs")
			expect(tools.map(({ name }) => name)).toEqual(repliesOnly ? [] : ["read"])
		} finally {
			await provider.close()
		}
	},
)

const replyAtLimit = "a".repeat(MAX_MESSAGE_TEXT_LENGTH)
const completionCases = [
	{ name: "ordinary reply", text: "Complete.", expected: "Complete.", truncated: false },
	{
		name: "provider output cap",
		text: "Partial reply.",
		stop: "max_tokens",
		expected: "Partial reply.",
		truncated: true,
	},
	{ name: "exact local limit", text: replyAtLimit, expected: replyAtLimit, truncated: false },
	{ name: "local output cap", text: replyAtLimit + "z", expected: replyAtLimit, truncated: true },
] as const

it.each(completionCases)("settles and recovers DeepSeek $name", async (scenario) => {
	const provider = await startScriptedMessagesServer(() => ({
		text: scenario.text,
		...("stop" in scenario ? { stop: scenario.stop } : {}),
	}))
	try {
		const { driver, reopen } = await fixture(provider.baseUrl)
		const { signal } = new AbortController()
		await driver.submit(first, signal)
		const settled = await driver.settle(first, signal)
		expect(settled).toEqual({
			ok: true,
			reply: {
				response_started_at: expect.any(Number),
				thinking: null,
				text: scenario.expected,
				...(scenario.truncated ? { truncated: true } : {}),
				input_tokens: 19,
				output_tokens: 7,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
				stop_reason: { type: "end_turn" },
			},
		})
		const recovered = await reopen()
		await recovered.submit(first, signal)
		expect(await recovered.settle(first, signal)).toEqual(settled)
		expect(provider.calls).toHaveLength(1)
	} finally {
		await provider.close()
	}
})

it("does not publish a DeepSeek operation after cancellation while its alarm is being saved", async () => {
	const alarm = Promise.withResolvers<void>()
	const scheduling = Promise.withResolvers<void>()
	const setAlarm = vi.fn(() => {
		scheduling.resolve()
		return alarm.promise
	})
	const provider = await startScriptedMessagesServer(() => ({ text: "Started unexpectedly." }))
	try {
		const { driver, rows } = await fixture(provider.baseUrl, undefined, setAlarm)
		const controller = new AbortController()
		const submit = driver.submit(first, controller.signal)
		await scheduling.promise
		expect(setAlarm).toHaveBeenCalledOnce()
		controller.abort()
		alarm.resolve()
		await expect(submit).rejects.toMatchObject({ name: "AbortError" })
		expect(rows.has(`dsh-operation:${first.operationId}`)).toBe(false)
		expect(provider.calls).toHaveLength(0)
	} finally {
		await provider.close()
	}
})

it.each(["sync", "event write"])(
	"reopens DeepSeek from its saved log after a failed %s",
	async (failure) => {
		let ended = false
		let failed = false
		const provider = await startScriptedMessagesServer(() => ({ text: "Recorded reply." }))
		try {
			const { driver } = await fixture(
				provider.baseUrl,
				(value) => {
					if (failure === "event write" && !failed && isEvent(value, "assistant/message")) {
						failed = true
						throw new Error("Injected event write failure.")
					}
					ended ||= isEvent(value, "turn/end")
				},
				undefined,
				async () => {
					if (failure === "sync" && ended && !failed) {
						failed = true
						throw new Error("Injected flush failure.")
					}
				},
			)
			const { signal } = new AbortController()
			await driver.submit(first, signal)
			await expect(driver.settle(first, signal)).rejects.toThrow(/write failed|flush failure/u)
			await driver.submit(first, signal)
			if (failure === "sync") {
				await expect(driver.settle(first, signal)).resolves.toMatchObject({
					ok: true,
					reply: { text: "Recorded reply." },
				})
			} else {
				await expect(driver.settle(first, signal)).resolves.toEqual(interruptedTurn)
			}
			expect(provider.calls).toHaveLength(1)
			const next = { ...first, operationId: "turn:2", turn: 2, text: "Continue." }
			await driver.submit(next, signal)
			await expect(driver.settle(next, signal)).resolves.toMatchObject({
				ok: true,
				reply: { text: "Recorded reply." },
			})
			expect(provider.calls).toHaveLength(2)
		} finally {
			await provider.close()
		}
	},
)

it.each([
	"before a model response",
	"after a successful tool step",
	"after a parked tool resumes",
] as const)("retains only recorded usage when the DeepSeek provider fails %s", async (scenario) => {
	const usage = {
		input_tokens: 19,
		output_tokens: 7,
		cache_read_input_tokens: 5,
		cache_creation_input_tokens: 3,
	}
	const tool = {
		name: "read_report",
		description: "Read the report.",
		parameters: { type: "object" },
	} as const
	const redirect = { redirect: "http://127.0.0.1:1/v1/messages" }
	const provider = await startScriptedMessagesServer(({ body }) =>
		scenario === "before a model response" || body.includes('"type":"tool_result"')
			? redirect
			: { tool: tool.name, id: "toolu_read_report", input: {}, usage },
	)
	let paused = scenario === "after a parked tool resumes"
	const action = {
		tool_use_id: "tu_read_report",
		awaits: "result",
		name: tool.name,
		mcp_server_name: "",
		input: {},
	} as const
	try {
		const { driver, reopen } = await fixture(provider.baseUrl, undefined, undefined, undefined, {
			list: async () => [tool],
			call: async () =>
				paused
					? { kind: "paused", action }
					: {
							kind: "result",
							result: { content: [{ type: "text", text: "Read." }], isError: false },
						},
		})
		const { signal } = new AbortController()
		await driver.submit(first, signal)
		const initial = await driver.settle(first, signal)
		if (paused) {
			expect(initial).toMatchObject({ ok: "paused", model_usage: usage })
			paused = false
			await driver.submit(first, signal)
		}
		const failed =
			scenario === "after a parked tool resumes" ? await driver.settle(first, signal) : initial
		expect(failed).toEqual({
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "deepseek_turn_failed",
				message: "DeepSeek could not complete the turn.",
				terminal: false,
				...(scenario === "after a successful tool step" ? { model_usage: usage } : {}),
			},
		})
		const recovered = await reopen()
		await recovered.submit(first, signal)
		expect(await recovered.settle(first, signal)).toEqual(failed)
		expect(provider.calls).toHaveLength(scenario === "before a model response" ? 1 : 2)
	} finally {
		await provider.close()
	}
})

it("omits an unpublished DeepSeek turn after reopening the stored transcript", async () => {
	const failed = {
		...first,
		turn: 2,
		operationId: "turn:2",
		text: "Unpublished input.",
		systemContext: "Unpublished system context.",
	}
	const next = {
		...first,
		turn: 3,
		operationId: "turn:3",
		text: "Continue after failure.",
		unpublishedOperationIds: [failed.operationId],
	}
	const provider = await startScriptedMessagesServer(({ body }) => {
		if (body.includes(next.text)) {
			return { text: "Continued." }
		}
		return body.includes(failed.text)
			? { redirect: "http://127.0.0.1:1/v1/messages" }
			: { text: "Published reply." }
	})
	try {
		const { driver, reopen } = await fixture(provider.baseUrl)
		const { signal } = new AbortController()
		await driver.submit(first, signal)
		await expect(driver.settle(first, signal)).resolves.toMatchObject({ ok: true })
		await driver.submit(failed, signal)
		await expect(driver.settle(failed, signal)).resolves.toMatchObject({
			ok: false,
			error: { error_type: "deepseek_turn_failed" },
		})
		const resumed = await reopen()
		await resumed.submit(next, signal)
		await expect(resumed.settle(next, signal)).resolves.toMatchObject({ ok: true })
		const continued = provider.calls.at(-1)?.body
		expect(continued).toContain(first.text)
		expect(continued).toContain("Published reply.")
		expect(continued).not.toContain(failed.text)
		expect(continued).not.toContain(failed.systemContext)

		const again = {
			...first,
			turn: 4,
			operationId: "turn:4",
			text: "Continue from the saved projection.",
		}
		const fresh = await reopen()
		await fresh.submit(again, signal)
		await expect(fresh.settle(again, signal)).resolves.toMatchObject({ ok: true })
		const restored = provider.calls.at(-1)?.body
		expect(restored).toContain(next.text)
		expect(restored).not.toContain(failed.text)
		expect(restored).not.toContain(failed.systemContext)
	} finally {
		await provider.close()
	}
})

const approvalCases = [
	{ mode: "allow", awaits: "confirmation", text: "Approved host result.", isError: false },
	{ mode: "deny", awaits: "confirmation", text: "Tool denied.", isError: true },
	{ mode: "result", awaits: "result", text: "Owner supplied the result.", isError: false },
] as const

it.each([
	{ paused: false, truncated: false, isError: false },
	{ paused: false, truncated: true, isError: true },
	{ paused: true, truncated: true, isError: false },
] as const)(
	"shows whether the DeepSeek tool result is partial ($paused, $truncated, $isError)",
	async ({ paused, truncated, isError }) => {
		const providerId = "toolu_report_text"
		const tool = {
			name: "read_report",
			description: "Read a report.",
			parameters: { type: "object" },
		} as const
		const provider = await startScriptedMessagesServer(({ body }) =>
			body.includes(`"tool_use_id":"${providerId}"`)
				? { text: "I read the result." }
				: { tool: tool.name, id: providerId, input: {} },
		)
		const text = "x".repeat(MAX_TOOL_RESULT_TEXT_LENGTH)
		const notice = "\n[Tool result truncated.]"
		const expected = truncated ? text.slice(0, -notice.length) + notice : text
		const action = {
			tool_use_id: "tool_1_1",
			awaits: "confirmation",
			name: tool.name,
			mcp_server_name: "reporting",
			input: {},
		} as const
		let answered = !paused
		let executions = 0
		try {
			const { driver, reopen } = await fixture(provider.baseUrl, undefined, undefined, undefined, {
				list: async () => [tool],
				call: async () => {
					if (!answered) {
						return { kind: "paused", action }
					}
					executions += 1
					return {
						kind: "result",
						result: { content: [{ type: "text", text }], isError },
						...(truncated ? { truncated: true } : {}),
					}
				},
			})
			const signal = new AbortController().signal
			await driver.submit(first, signal)
			if (paused) {
				await expect(driver.settle(first, signal)).resolves.toMatchObject({
					ok: "paused",
					calls: [action],
				})
				answered = true
				const recovered = await reopen()
				await recovered.submit(first, signal)
				await expect(recovered.settle(first, signal)).resolves.toMatchObject({ ok: true })
			} else {
				await expect(driver.settle(first, signal)).resolves.toMatchObject({ ok: true })
			}
			expect(provider.calls).toHaveLength(2)
			expect(provider.calls[1]?.body).toContain(`"tool_use_id":"${providerId}"`)
			expect(provider.calls[1]?.body).toContain(`"is_error":${String(isError)}`)
			expect(provider.calls[1]?.body).toContain(
				JSON.stringify(isError ? `Error: ${expected}` : expected),
			)
			expect(executions).toBe(1)
			const recovered = await reopen()
			await recovered.submit(first, signal)
			await expect(recovered.settle(first, signal)).resolves.toMatchObject({ ok: true })
			expect(provider.calls).toHaveLength(2)
			expect(executions).toBe(1)
		} finally {
			await provider.close()
		}
	},
)

it.each(approvalCases)("resumes a DeepSeek $mode tool after cold recovery", async (scenario) => {
	const providerId = "toolu_checkfu_approval"
	const provider = await startScriptedMessagesServer(({ body }) =>
		body.includes(`"tool_use_id":"${providerId}"`)
			? { text: "Continued from the result." }
			: { tool: "approval_fixture", id: providerId, input: {} },
	)
	let answered = false
	let executions = 0
	let durableResult: Awaited<ReturnType<HarnessToolHost["call"]>> | undefined
	const action = {
		tool_use_id: "tool_1_1",
		awaits: scenario.awaits,
		name: "approval_fixture",
		mcp_server_name: "fixture",
		input: {},
	}
	const call = vi.fn<HarnessToolHost["call"]>(async (_request, workspaceCall) => {
		expect(workspaceCall).toEqual({ id: providerId, name: "approval_fixture", arguments: {} })
		if (!answered) {
			return { kind: "paused", action }
		}
		if (durableResult === undefined) {
			executions += scenario.mode === "allow" ? 1 : 0
			durableResult = {
				kind: "result",
				result: { content: [{ type: "text", text: scenario.text }], isError: scenario.isError },
			}
		}
		return durableResult
	})
	let failWrite = scenario.mode === "result"
	try {
		const { driver, reopen } = await fixture(
			provider.baseUrl,
			(value) => {
				if (failWrite && answered && isEvent(value, "tool/result")) {
					failWrite = false
					throw new Error("Interrupted while installing the resolved tool result.")
				}
			},
			undefined,
			undefined,
			{
				list: async () => [
					{
						name: "approval_fixture",
						description: "A Checkfu-managed tool.",
						parameters: { type: "object", properties: {} },
					},
				],
				call,
			},
		)
		const { signal } = new AbortController()
		await driver.submit(first, signal)
		const paused = await driver.settle(first, signal)
		expect(paused).toMatchObject({
			ok: "paused",
			calls: [action],
			model_usage: { input_tokens: 19, output_tokens: 7 },
		})
		expect(executions).toBe(0)
		expect(provider.calls).toHaveLength(1)

		let resumed = await reopen()
		await resumed.submit(first, signal)
		await expect(resumed.settle(first, signal)).resolves.toEqual(paused)
		expect(provider.calls).toHaveLength(1)
		answered = true
		if (scenario.mode === "result") {
			await expect(resumed.submit(first, signal)).rejects.toThrow(
				"DeepSeek session event write failed",
			)
			expect(provider.calls).toHaveLength(1)
			resumed = await reopen()
		}
		await resumed.submit(first, signal)
		const result = await resumed.settle(first, signal)
		expect(result).toMatchObject({
			ok: true,
			reply: { text: "Continued from the result.", input_tokens: 19, output_tokens: 7 },
		})
		expect(executions).toBe(scenario.mode === "allow" ? 1 : 0)
		expect(provider.calls).toHaveLength(2)
		expect(provider.calls[1]?.body).toContain(`"id":"${providerId}"`)
		expect(provider.calls[1]?.body).toContain(`"tool_use_id":"${providerId}"`)
		expect(provider.calls[1]?.body).toContain(`"is_error":${String(scenario.isError)}`)
		expect(provider.calls[1]?.body).toContain(scenario.text)
		expect(provider.calls[1]?.body).not.toContain("Waiting for the tool result.")
		const reread = await reopen()
		await reread.submit(first, signal)
		await expect(reread.settle(first, signal)).resolves.toEqual(result)
		expect(provider.calls).toHaveLength(2)
	} finally {
		await provider.close()
	}
})

it("omits a failed resumed DeepSeek turn and its resolved result from later prompts", async () => {
	const providerId = "toolu_unpublished_resolution"
	const discardedResult = "The approved result is unpublished."
	const followUp = "Resuming after the failed tool turn."
	const provider = await startScriptedMessagesServer(({ body }) => {
		if (body.includes(followUp)) {
			return { text: "A new reply." }
		}
		return body.includes(`"tool_use_id":"${providerId}"`)
			? { redirect: "http://127.0.0.1:1/v1/messages" }
			: { tool: "approval_fixture", id: providerId, input: {} }
	})
	let answered = false
	try {
		const { driver, reopen } = await fixture(provider.baseUrl, undefined, undefined, undefined, {
			list: async () => [
				{
					name: "approval_fixture",
					description: "Checkfu-managed tool.",
					parameters: { type: "object", properties: {} },
				},
			],
			call: async () =>
				answered
					? {
							kind: "result",
							result: { content: [{ type: "text", text: discardedResult }], isError: false },
						}
					: {
							kind: "paused",
							action: {
								tool_use_id: "tool_1_1",
								awaits: "result",
								name: "approval_fixture",
								mcp_server_name: "",
								input: {},
							},
						},
		})
		const { signal } = new AbortController()
		await driver.submit(first, signal)
		await expect(driver.settle(first, signal)).resolves.toMatchObject({ ok: "paused" })
		answered = true
		await driver.submit(first, signal)
		await expect(driver.settle(first, signal)).resolves.toMatchObject({ ok: false })
		expect(provider.calls[1]?.body).toContain(discardedResult)

		const next = {
			...first,
			turn: 2,
			operationId: "turn:2",
			text: followUp,
			unpublishedOperationIds: [first.operationId],
		}
		const resumed = await reopen()
		await resumed.submit(next, signal)
		await expect(resumed.settle(next, signal)).resolves.toMatchObject({ ok: true })
		const continued = provider.calls[2]?.body
		expect(continued).toContain(followUp)
		expect(continued).not.toContain(first.text)
		expect(continued).not.toContain(providerId)
		expect(continued).not.toContain(discardedResult)
	} finally {
		await provider.close()
	}
})

it("applies updated per-turn system prompts on subsequent turns", async () => {
	const provider = await startScriptedMessagesServer(() => ({ text: "Acknowledged." }))
	try {
		const turn1: HarnessTurnRequest = {
			...first,
			system: "First turn system prompt.",
		}
		const { driver } = await fixture(
			provider.baseUrl,
			undefined,
			undefined,
			undefined,
			undefined,
			turn1,
		)
		const { signal } = new AbortController()
		await driver.submit(turn1, signal)
		await expect(driver.settle(turn1, signal)).resolves.toMatchObject({ ok: true })
		const turn2: HarnessTurnRequest = {
			...turn1,
			turn: 2,
			operationId: "turn:2",
			system: "Second turn updated system prompt.",
			text: "Follow up.",
		}
		await driver.submit(turn2, signal)
		await expect(driver.settle(turn2, signal)).resolves.toMatchObject({ ok: true })
		expect(provider.calls).toHaveLength(2)
		expect(JSON.stringify(decodePrompt(provider.calls[0]?.body ?? "{}").system)).toContain(
			"First turn system prompt.",
		)
		const secondSystem = JSON.stringify(decodePrompt(provider.calls[1]?.body ?? "{}").system)
		expect(secondSystem).toContain("Second turn updated system prompt.")
		expect(secondSystem).not.toContain("First turn system prompt.")
	} finally {
		await provider.close()
	}
})
