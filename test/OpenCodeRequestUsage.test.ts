import { expect, it, vi } from "vitest"
import { makeHarnessUsageReceipts } from "../src/Harness/HarnessUsageReceipts.ts"
import {
	openCodeImageFingerprint,
	openCodeProviderToolId,
} from "../src/Harness/OpenCodeImageResults.ts"
import { openCodeRequestUsage } from "../src/Harness/OpenCodeRequestUsage.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { ModelSpendRefused } from "../src/Pi/ModelUsageCalls.ts"
import type { ModelUsageRecorder } from "../src/Pi/ModelUsageCalls.ts"

const endpoint = new URL("https://provider.test/v1/messages")
const receiptKey = "checkfu/opencode/pending-model-receipt"
const owner: HarnessTurnRequest = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	provider: "anthropic",
	modelId: "fixture-model",
	system: null,
	text: "Check the source.",
	unpublishedOperationIds: [],
}
const message = "msg_turn-1"
const request = (signal: AbortSignal = AbortSignal.timeout(10_000), boundary = message) =>
	new Request(endpoint, {
		method: "POST",
		signal,
		body: JSON.stringify({ model: owner.modelId, stream: true, metadata: { user_id: boundary } }),
	})
const receiptStorage = () => {
	const rows = new Map<string, unknown>()
	return {
		kv: {
			get: <A>(key: string) => rows.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				rows.set(key, structuredClone(value))
			},
			delete: (key: string) => rows.delete(key),
		},
		sync: vi.fn(async () => {}),
	}
}
const openTransport = (
	receipts: ReturnType<typeof makeHarnessUsageReceipts>["openCode"],
	storage: ReturnType<typeof receiptStorage>,
	turns = [owner],
	scheduleRecovery = async () => {},
	toolLimitReached = (_operation: string) => false,
) =>
	openCodeRequestUsage({
		endpoint,
		session: "sess_00000000000000000000000000000000",
		receipts,
		storage,
		readRequest: (operation) => turns.find(({ operationId }) => operationId === operation),
		ownsRequest: (operation, id) => id === `msg_${operation.replace(":", "-")}`,
		toolLimitReached,
		scheduleRecovery,
	})
const transport = (record: ModelUsageRecorder, storage = receiptStorage(), turns = [owner]) =>
	openTransport(makeHarnessUsageReceipts(storage, record).openCode, storage, turns)

const providerMessage = (reason: string) =>
	new Response(
		[
			'data: {"type":"message_start","message":{"usage":{"input_tokens":19}}}',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"First part."}}',
			`data: {"type":"message_delta","delta":{"stop_reason":"${reason}"},"usage":{"output_tokens":7}}`,
			'data: {"type":"message_stop"}',
		].join("\n\n") + "\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	)

it("restores only the matching image error and never forwards private request metadata", async () => {
	const id = openCodeProviderToolId("tool:legacy.🐝")
	expect(id).toBe("tool_legacy___")
	const image = {
		type: "image",
		source: { type: "base64", media_type: "image/png", data: "iVBORw==" },
	}
	const error = {
		type: "tool_result",
		tool_use_id: id,
		content: [{ type: "text", text: "Failed." }, image],
	}
	const success = { ...error, content: [{ type: "text", text: "Read." }, image] }
	const match = await openCodeImageFingerprint(id, [
		{ type: "text", text: "Failed." },
		{ type: "file", mime: "image/png", uri: "data:image/png;base64,iVBORw==" },
	])
	const compacted = {
		role: "user",
		content: [{ type: "text", text: "Earlier tool reported: Failed." }],
	}
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const relay = transport(record)
	const sent: Array<unknown> = []
	const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		sent.push(await new Request(input).json())
		return providerMessage("end_turn")
	})
	const send = (messages: Array<unknown>, signal?: AbortSignal) =>
		relay.fetch(
			new Request(endpoint, {
				method: "POST",
				...(signal === undefined ? {} : { signal }),
				body: JSON.stringify({
					model: owner.modelId,
					stream: true,
					metadata: { user_id: JSON.stringify([message, [match]]) },
					messages,
				}),
			}),
		)
	try {
		await expect(send([{ role: "user", content: [error, error] }])).rejects.toThrow(
			"ambiguous image tool results",
		)
		expect(record.begin).not.toHaveBeenCalled()
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const signal = new AbortController()
		const digest = crypto.subtle.digest.bind(crypto.subtle)
		const hold = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (...args) => {
			entered.resolve()
			await release.promise
			return digest(...args)
		})
		const pending = send([{ role: "user", content: [error] }], signal.signal)
		try {
			await entered.promise
			await expect(send([{ role: "user", content: [success, error] }])).rejects.toThrow(
				"could not account for another request",
			)
			expect(record.begin).not.toHaveBeenCalled()
			signal.abort()
			release.resolve()
			await expect(pending).rejects.toThrow("lost its turn before dispatch")
			expect(record.begin).not.toHaveBeenCalled()
		} finally {
			release.resolve()
			await pending.catch(() => undefined)
			hold.mockRestore()
		}
		await (await send([{ role: "user", content: [success, error] }])).text()
		await (await send([compacted])).text()
		expect(sent).toEqual([
			{
				model: owner.modelId,
				stream: true,
				messages: [{ role: "user", content: [success, { ...error, is_error: true }] }],
			},
			{ model: owner.modelId, stream: true, messages: [compacted] },
		])
	} finally {
		fetcher.mockRestore()
	}
})

it("blocks a restarted tool continuation after its first network dispatch", async () => {
	const storage = receiptStorage()
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		entered.resolve()
		await release.promise
		return providerMessage("end_turn")
	})
	const metadata = JSON.stringify([message, [], "assistant-that-called-the-tool"])
	const original = transport(record, storage)
	const pending = original.fetch(request(undefined, metadata))
	try {
		await entered.promise
		const reopened = transport(record, storage)
		const duplicate = await reopened.fetch(request(undefined, metadata))
		expect(duplicate.status).toBe(400)
		const afterReceiptLoss = transport(record, storage)
		expect(afterReceiptLoss.endingOf(message)).toEqual({ type: "interrupted_recovery" })
		expect(afterReceiptLoss.endingOf("msg_turn-2")).toBeUndefined()
		expect(record.begin).toHaveBeenCalledTimes(1)
		expect(fetcher).toHaveBeenCalledTimes(1)
	} finally {
		release.resolve()
		await (await pending).text()
		fetcher.mockRestore()
	}
	expect(record.settle).toHaveBeenCalledTimes(1)
})

it("recovers a projected provider cap only for its completed segment", async () => {
	const storage = receiptStorage()
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(providerMessage("max_tokens"))
		.mockResolvedValueOnce(providerMessage("end_turn"))
	try {
		const relay = transport(record, storage)
		expect(relay.endingOf(message)).toBeUndefined()
		const capped = await relay.fetch(request())
		expect(await capped.text()).toContain('"stop_reason":"end_turn"')
		const restarted = transport(record, storage)
		expect(restarted.endingOf(message)).toEqual({ type: "output_limit" })
		expect(restarted.endingOf("msg_turn-1-segment-2")).toBeUndefined()
		expect(restarted.endingOf("msg_turn-2")).toBeUndefined()
		expect(record.settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ usage_known: true, input_tokens: 19, output_tokens: 7 }),
		)
		const completed = await restarted.fetch(request())
		await completed.text()
		expect(restarted.endingOf(message)).toBeUndefined()
		expect(fetcher).toHaveBeenCalledTimes(2)
	} finally {
		fetcher.mockRestore()
	}
})

it("retains a confirmed provider refusal on reopen and only allows the next turn to dispatch", async () => {
	const storage = receiptStorage()
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const next = { ...owner, operationId: "turn:2", turn: 2 }
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(providerMessage("refusal"))
		.mockResolvedValueOnce(providerMessage("end_turn"))
	const metadata = JSON.stringify([message, [], "assistant-that-called-the-tool"])
	try {
		const original = transport(record, storage)
		expect(await (await original.fetch(request(undefined, metadata))).text()).toContain(
			'"stop_reason":"refusal"',
		)
		const restarted = transport(record, storage, [owner, next])
		expect(restarted.endingOf(message)).toEqual({
			type: "refusal",
			text: "The model refused to complete the request.",
		})
		const retried = await restarted.fetch(request(undefined, metadata))
		expect(retried.status).toBe(400)
		await retried.body?.cancel()
		expect(restarted.endingOf(message)?.type).toBe("refusal")
		expect(fetcher).toHaveBeenCalledTimes(1)
		expect(record.settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ usage_known: true, input_tokens: 19, output_tokens: 7 }),
		)
		const newTurn = await restarted.fetch(request(AbortSignal.timeout(10_000), "msg_turn-2"))
		expect(await newTurn.text()).toContain('"stop_reason":"end_turn"')
		expect(restarted.endingOf("msg_turn-2")).toBeUndefined()
		expect(fetcher).toHaveBeenCalledTimes(2)
	} finally {
		fetcher.mockRestore()
	}
})

it("returns a terminal refusal and releases the unadmitted receipt when spending is blocked", async () => {
	const storage = receiptStorage()
	const begin = vi.fn(async () => {
		throw new ModelSpendRefused({ reason: "budget_unavailable" })
	})
	const settle = vi.fn(async () => {})
	const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response())
	try {
		const relay = transport({ begin, settle }, storage)
		for (const response of [await relay.fetch(request()), await relay.fetch(request())]) {
			expect(response.status).toBe(403)
			expect(response.headers.get("x-should-retry")).toBe("false")
		}
		expect(begin).toHaveBeenCalledOnce()
		expect(fetcher).not.toHaveBeenCalled()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ close_unadmitted: true }),
		)
		expect(storage.kv.get(receiptKey)).toBeUndefined()
	} finally {
		fetcher.mockRestore()
	}
})

it("persists the receipt before admission, dispatch, and final acknowledgement", async () => {
	const storage = receiptStorage()
	const session = () => storage.kv.get(receiptKey)
	const begin = vi.fn<ModelUsageRecorder["begin"]>(async ({ request_id }) => {
		expect(storage.sync).toHaveBeenCalledTimes(1)
		expect(session()).toMatchObject({ request_id, close_unadmitted: true })
	})
	const settle = vi.fn<ModelUsageRecorder["settle"]>(async (receipt) => {
		expect(storage.sync).toHaveBeenCalledTimes(3)
		expect(session()).toEqual(receipt)
	})
	const scheduleRecovery = vi.fn(async () => {})
	const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		expect(storage.sync).toHaveBeenCalledTimes(2)
		expect(session()).toMatchObject({
			request_id: begin.mock.calls[0]?.[0].request_id,
			usage_known: false,
			cost: { type: "unknown", micro_usd: null },
		})
		return new Response(null, { status: 429 })
	})
	try {
		const receipts = makeHarnessUsageReceipts(storage, { begin, settle })
		const relay = openTransport(receipts.openCode, storage, [owner], scheduleRecovery)
		expect((await relay.fetch(request())).status).toBe(429)
		expect(settle).toHaveBeenCalledOnce()
		expect(scheduleRecovery).not.toHaveBeenCalled()
		expect(session()).toBeUndefined()
	} finally {
		fetcher.mockRestore()
	}
})

it("does not dispatch when the turn is interrupted during durable checkpointing", async () => {
	const storage = receiptStorage()
	const caller = new AbortController()
	storage.sync
		.mockImplementationOnce(async () => {})
		.mockImplementationOnce(async () => {
			caller.abort()
		})
	const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {})
	const settle = vi.fn(async () => {})
	const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
	try {
		await expect(
			transport({ begin, settle }, storage).fetch(request(caller.signal)),
		).rejects.toThrow("lost its turn before dispatch")
		expect(fetcher).not.toHaveBeenCalled()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				request_id: begin.mock.calls[0]?.[0].request_id,
				usage_known: true,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			}),
		)
		expect(storage.kv.get(receiptKey)).toBeUndefined()
	} finally {
		fetcher.mockRestore()
	}
})

it.each(["before admission", "before dispatch"])(
	"does not dispatch when the tool limit is reached %s",
	async (stage) => {
		const storage = receiptStorage()
		let limited = stage === "before admission"
		if (!limited) {
			storage.sync
				.mockImplementationOnce(async () => {})
				.mockImplementationOnce(async () => {
					limited = true
				})
		}
		const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {})
		const settle = vi.fn(async () => {})
		const receipts = makeHarnessUsageReceipts(storage, { begin, settle })
		const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
		try {
			const relay = openTransport(receipts.openCode, storage, [owner], undefined, () => limited)
			await expect(relay.fetch(request())).rejects.toThrow(
				"The harness reached its tool call limit.",
			)
			expect(fetcher).not.toHaveBeenCalled()
			if (stage === "before admission") {
				expect(begin).not.toHaveBeenCalled()
				expect(settle).not.toHaveBeenCalled()
			} else {
				expect(begin).toHaveBeenCalledOnce()
				expect(settle).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						request_id: begin.mock.calls[0]?.[0].request_id,
						cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
					}),
				)
			}
			expect(storage.kv.get(receiptKey)).toBeUndefined()
		} finally {
			fetcher.mockRestore()
		}
	},
)

it("does not admit an interrupted turn while recovering a previous receipt", async () => {
	const caller = new AbortController()
	const storage = receiptStorage()
	const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {})
	const settle = vi
		.fn<ModelUsageRecorder["settle"]>(async () => {})
		.mockRejectedValueOnce(new Error("Ledger acknowledgement was lost."))
		.mockImplementationOnce(async () => caller.abort())
	const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		return new Response(null, { status: 429 })
	})
	try {
		const next = { ...owner, operationId: "turn:2", turn: 2 }
		const relay = transport({ begin, settle }, storage, [owner, next])
		await expect(relay.fetch(request())).rejects.toThrow("Ledger acknowledgement was lost.")
		await expect(relay.fetch(request(caller.signal, "msg_turn-2"))).rejects.toThrow(
			"lost its turn before dispatch",
		)
		expect(begin.mock.calls.map(([input]) => input.turn)).toEqual([1])
		expect(fetcher).toHaveBeenCalledOnce()
		expect(settle.mock.calls).toHaveLength(2)
		expect(settle.mock.calls[1]).toEqual(settle.mock.calls[0])
		expect(storage.kv.get(receiptKey)).toBeUndefined()
	} finally {
		fetcher.mockRestore()
	}
})

it("does not admit a turn interrupted while saving the admission checkpoint", async () => {
	const caller = new AbortController()
	const storage = receiptStorage()
	storage.sync.mockImplementationOnce(async () => caller.abort())
	const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {})
	const settle = vi.fn<ModelUsageRecorder["settle"]>(async () => {})
	const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
	try {
		await expect(
			transport({ begin, settle }, storage).fetch(request(caller.signal)),
		).rejects.toThrow("lost its turn before dispatch")
		expect(begin).not.toHaveBeenCalled()
		expect(fetcher).not.toHaveBeenCalled()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				close_unadmitted: true,
				usage_known: true,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			}),
		)
		expect(storage.kv.get(receiptKey)).toBeUndefined()
	} finally {
		fetcher.mockRestore()
	}
})

it("settles unknown usage when a request aborts without a response reader", async () => {
	const caller = new AbortController()
	const begin = vi.fn(async () => {})
	const settle = vi.fn(async () => {})
	const cancel = vi.fn()
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(
				new TextEncoder().encode(
					'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
				),
			)
		},
		cancel,
	})
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(upstream, { headers: { "content-type": "text/event-stream" } }))
	try {
		const response = await transport({ begin, settle }).fetch(request(caller.signal))
		expect(response.bodyUsed).toBe(false)
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).not.toHaveBeenCalled()
		caller.abort()
		await vi.waitFor(() =>
			expect(settle).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ usage_known: false, cost: { type: "unknown", micro_usd: null } }),
			),
		)
		expect(cancel).toHaveBeenCalledOnce()
		await expect(response.text()).rejects.toMatchObject({ name: "AbortError" })
	} finally {
		fetcher.mockRestore()
	}
})

it("fences retries after a dispatched request cannot settle its receipt", async () => {
	const begin = vi.fn(async () => {})
	const settle = vi.fn(async () => {
		throw new Error("Meter unavailable.")
	})
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(null, { status: 429 }))
	try {
		const relay = transport({ begin, settle })
		await expect(relay.fetch(request())).rejects.toThrow("Meter unavailable.")
		await expect(relay.fetch(request())).rejects.toThrow("could not account")
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledOnce()
		expect(fetcher).toHaveBeenCalledOnce()
	} finally {
		fetcher.mockRestore()
	}
})

it.each(["idle", "interrupted"] as const)(
	"requests recovery only after settlement fails on a warm %s turn",
	async (state) => {
		const storage = receiptStorage()
		const caller = new AbortController()
		const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {})
		const settle = vi
			.fn<ModelUsageRecorder["settle"]>(async () => {})
			.mockRejectedValueOnce(new Error("Meter unavailable."))
		const sent = Promise.withResolvers<void>()
		const response = Promise.withResolvers<Response>()
		const send = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			sent.resolve()
			return response.promise
		})
		const receipts = makeHarnessUsageReceipts(storage, { begin, settle })
		const scheduleRecovery = vi.fn(async () => {
			await receipts.openCode.recover()
		})
		const relay = openTransport(receipts.openCode, storage, [owner], scheduleRecovery)
		try {
			const completed = expect(relay.fetch(request(caller.signal))).rejects.toThrow(
				"Meter unavailable.",
			)
			await sent.promise
			await receipts.openCode.recover()
			expect(settle).not.toHaveBeenCalled()
			expect(scheduleRecovery).not.toHaveBeenCalled()
			if (state === "interrupted") {
				caller.abort()
				response.reject(caller.signal.reason)
			} else {
				response.resolve(new Response(null, { status: 429 }))
			}
			await completed
			const pending = settle.mock.calls[0]?.[0]
			expect(pending).toMatchObject({ request_id: begin.mock.calls[0]?.[0].request_id })
			expect(scheduleRecovery).toHaveBeenCalledOnce()
			await receipts.openCode.recover()
			expect(settle).toHaveBeenCalledTimes(2)
			expect(settle.mock.calls).toEqual([[pending], [pending]])
			expect(storage.kv.get(receiptKey)).toBeUndefined()
			expect(send).toHaveBeenCalledOnce()
		} finally {
			send.mockRestore()
		}
	},
)

it("reconciles a dispatched receipt when the runtime is reopened before settlement", async () => {
	const storage = receiptStorage()
	const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {})
	const settle = vi.fn(async () => {})
	const caller = new AbortController()
	const upstream = new ReadableStream<Uint8Array>()
	const send = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(upstream, { headers: { "content-type": "text/event-stream" } }))
	try {
		await transport({ begin, settle }, storage).fetch(request(caller.signal))
		expect(settle).not.toHaveBeenCalled()
		const reopened = transport({ begin, settle }, storage)
		await reopened.recover()
		await reopened.recover()
		expect(begin).toHaveBeenCalledOnce()
		expect(send).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				request_id: begin.mock.calls[0]?.[0].request_id,
				usage_known: false,
				cost: { type: "unknown", micro_usd: null },
			}),
		)
	} finally {
		send.mockRestore()
	}
})

it.each([false, true])(
	"queues a failed fallback recovery and preserves its error when scheduling fails: %s",
	async (scheduleFails) => {
		const storage = receiptStorage()
		const ledgerError = new Error("Ledger unavailable.")
		const settle = vi.fn(async () => {
			throw ledgerError
		})
		const scheduleRecovery = vi.fn(async () => {
			if (scheduleFails) {
				throw new Error("Alarm storage unavailable.")
			}
		})
		const record = { begin: vi.fn(async () => {}), settle }
		const receipts = makeHarnessUsageReceipts(storage, record)
		const relay = openTransport(receipts.openCode, storage, [owner], scheduleRecovery)
		const caller = new AbortController()
		const send = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } }),
			)
		try {
			const result = await relay.fetch(request(caller.signal))
			const stored = storage.kv.get(receiptKey)
			const restarted = makeHarnessUsageReceipts(storage, record)
			await expect(
				openTransport(restarted.openCode, storage, [owner], scheduleRecovery).recover(),
			).rejects.toBe(ledgerError)
			expect(scheduleRecovery).toHaveBeenCalledOnce()
			expect(settle).toHaveBeenCalledExactlyOnceWith(stored)
			expect(storage.kv.get(receiptKey)).toEqual(stored)
			expect(send).toHaveBeenCalledOnce()
			await result.body?.cancel()
		} finally {
			send.mockRestore()
		}
	},
)

it.each([false, true])(
	"closes a lost admission reply when initial settlement fails: %s",
	async (fails) => {
		const storage = receiptStorage()
		const scheduleRecovery = vi.fn(async () => {})
		const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {
			throw new Error("Admission reply lost.")
		})
		const settle = vi.fn(async () => {})
		if (fails) {
			settle.mockRejectedValueOnce(new Error("Meter unavailable."))
		}
		const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
		try {
			const receipts = makeHarnessUsageReceipts(storage, { begin, settle })
			const relay = openTransport(receipts.openCode, storage, [owner], scheduleRecovery)
			await expect(relay.fetch(request())).rejects.toThrow("Admission reply lost.")
			await expect(relay.fetch(request())).rejects.toThrow("could not account")
			expect(scheduleRecovery).toHaveBeenCalledTimes(fails ? 1 : 0)
			expect(settle).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					request_id: begin.mock.calls[0]?.[0].request_id,
					usage_known: true,
					close_unadmitted: true,
					cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
				}),
			)
			const reopened = transport({ begin, settle }, storage)
			await reopened.recover()
			await reopened.recover()
			expect(begin).toHaveBeenCalledOnce()
			expect(send).not.toHaveBeenCalled()
			expect(settle).toHaveBeenCalledTimes(fails ? 2 : 1)
			expect(settle.mock.lastCall).toEqual(settle.mock.calls[0])
		} finally {
			send.mockRestore()
		}
	},
)

it("routes non-model requests through egressFetch and fails closed when blockDefaultEgress is set (C15)", async () => {
	const storage = receiptStorage()
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const receipts = makeHarnessUsageReceipts(storage, record).openCode
	const globalFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("leaked"))
	try {
		const egressFetch = vi.fn(async (input: Request | URL | string) => {
			const req = new Request(input)
			return new Response(`proxied:${req.url}`, { status: 200 })
		})
		const gated = openCodeRequestUsage({
			endpoint,
			session: "sess_00000000000000000000000000000000",
			receipts,
			storage,
			readRequest: () => owner,
			ownsRequest: () => true,
			scheduleRecovery: async () => {},
			egressFetch,
		})
		const proxied = await gated.fetch("https://external.example/docs")
		expect(proxied.status).toBe(200)
		expect(await proxied.text()).toBe("proxied:https://external.example/docs")
		expect(globalFetch).not.toHaveBeenCalled()

		const blocked = openCodeRequestUsage({
			endpoint,
			session: "sess_00000000000000000000000000000000",
			receipts,
			storage,
			readRequest: () => owner,
			ownsRequest: () => true,
			scheduleRecovery: async () => {},
			blockDefaultEgress: true,
		})
		const denied = await blocked.fetch("https://external.example/blocked")
		expect(denied.status).toBe(403)
		expect(denied.headers.get("x-checkfu-egress-blocked")).toBe("true")
		expect(globalFetch).not.toHaveBeenCalled()
	} finally {
		globalFetch.mockRestore()
	}
})

it("classifies upstream 401 auth rejections as credentialRejectedOf and short-circuits retries", async () => {
	const storage = receiptStorage()
	const record = { begin: vi.fn(async () => {}), settle: vi.fn(async () => {}) }
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(
			Response.json(
				{ type: "error", error: { type: "authentication_error", message: "invalid api key" } },
				{ status: 401 },
			),
		)
	try {
		const relay = transport(record, storage)
		expect(relay.credentialRejectedOf(message)).toBe(false)
		const firstRes = await relay.fetch(request())
		expect(firstRes.status).toBe(401)
		expect(firstRes.headers.get("x-should-retry")).toBe("false")
		expect(relay.credentialRejectedOf(message)).toBe(true)
		expect(relay.credentialRejectedOf("msg_turn-2")).toBe(false)

		const retryRes = await relay.fetch(request())
		expect(retryRes.status).toBe(401)
		expect(retryRes.headers.get("x-should-retry")).toBe("false")
		expect(fetcher).toHaveBeenCalledOnce()
		expect(record.begin).toHaveBeenCalledOnce()
		expect(record.settle).toHaveBeenCalledOnce()
	} finally {
		fetcher.mockRestore()
	}
})
