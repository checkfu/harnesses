import type { SqlStorageCursor, SqlStorageValue } from "@cloudflare/workers-types"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { createStandaloneHostPolicy } from "../src/Host/Policy.ts"
import { createHarnessLifecycle } from "../src/Host/Lifecycle.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"

const makeMemoryState = (name = "sess_00000000000000000000000000000001"): WorkerObjectState => {
	const db = new DatabaseSync(":memory:")
	const kv = new Map<string, unknown>()
	let alarmAt: number | null = null
	const storage = {
		kv: {
			get: <T>(key: string) => kv.get(key) as T | undefined,
			put: (key: string, value: unknown) => {
				kv.set(key, value)
			},
			delete: (key: string) => kv.delete(key),
			list: <T = unknown>(options?: { readonly prefix?: string }): Iterable<[string, T]> => {
				const prefix = options?.prefix ?? ""
				const entries: Array<[string, T]> = []
				for (const [key, value] of kv.entries()) {
					if (key.startsWith(prefix)) {
						entries.push([key, value as T])
					}
				}
				return entries
			},
		},
		sql: {
			exec: <T extends Record<string, SqlStorageValue>>(
				query: string,
				...bindings: ReadonlyArray<unknown>
			): SqlStorageCursor<T> => {
				const statement = db.prepare(query)
				const bound = bindings as Array<string | number | null | Uint8Array>
				const rows = /^\s*SELECT/iu.test(query)
					? statement.all(...bound)
					: (statement.run(...bound), [])
				return rows as unknown as SqlStorageCursor<T>
			},
		} as WorkerObjectState["storage"]["sql"],
		transactionSync: <T>(fn: () => T) => fn(),
		sync: () => Promise.resolve(),
		getAlarm: () => Promise.resolve(alarmAt),
		setAlarm: (time: number | Date) => {
			alarmAt = typeof time === "number" ? time : time.getTime()
			return Promise.resolve()
		},
		deleteAlarm: () => {
			alarmAt = null
			return Promise.resolve()
		},
		deleteAll: () => {
			kv.clear()
			const tables = db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
				.all() as Array<{ readonly name: string }>
			for (const { name: table } of tables) {
				db.exec(`DROP TABLE IF EXISTS "${table}"`)
			}
			return Promise.resolve()
		},
	}
	return {
		id: {
			name,
			toString: () => name,
			equals: (other: { toString: () => string }) => other.toString() === name,
		},
		storage,
		waitUntil: () => {},
		blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
	} as unknown as WorkerObjectState
}

describe("HarnessLifecycle Promise API (#209)", () => {
	it("supports submit, wait, durable approval answer across restart, abort, and reset", async () => {
		const state = makeMemoryState("sess_00000000000000000000000000000002")
		const hostPolicy = createStandaloneHostPolicy()
		let stepCalls = 0
		let readExecutions = 0

		const customFetch: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			expect(request.url).toBe("https://custom.lifecycle.test/step")
			if (request.method === "GET") {
				return Response.json({ versions: [2] })
			}
			stepCalls += 1
			const rawBody = await request.text()
			const body = JSON.parse(rawBody) as {
				readonly step: number
				readonly input: string
				readonly tool_results: ReadonlyArray<{ readonly text: string }>
			}
			if (body.input === "Reset check") {
				return Response.json({ version: 2, type: "reply", text: "Fresh after reset." })
			}
			if (body.step === 1) {
				return Response.json({
					version: 2,
					type: "tool_call",
					id: "call_lifecycle_read",
					name: "read",
					arguments: { path: "/report" },
				})
			}
			return Response.json({
				version: 2,
				type: "reply",
				text: `Approved: ${body.tool_results[0]?.text ?? ""}`,
			})
		}

		const openLifecycle = () =>
			createHarnessLifecycle({
				state,
				open: (objectState) => ({
					harness: "custom",
					state: objectState,
					providerConfig: { env: {} },
					usage: hostPolicy.usage,
					custom: {
						endpoint: "https://custom.lifecycle.test/step",
						token: "lifecycle-token-123456",
						protocol: 2,
						fetch: customFetch,
					},
					workspace: () => ({
						declarations: () =>
							Promise.resolve([
								{
									name: "read",
									description: "Read the report.",
									parameters: {
										type: "object",
										properties: { path: { type: "string" } },
										required: ["path"],
									},
								},
							]),
						enter: () => Promise.resolve(true),
						call: () => {
							readExecutions += 1
							return Promise.resolve({
								content: [{ type: "text", text: "Service healthy" }],
								isError: false,
							})
						},
						saveToolResultFiles: () => Promise.resolve(true),
					}),
				}),
				defaults: {
					provider: "custom",
					modelId: "lifecycle-v2",
					builtins: { tools: { read: { policy: "always_ask" } } },
				},
			})

		const firstInstance = openLifecycle()
		const submitted = await firstInstance.submit("Read the service report.")
		expect(submitted.turn).toBe(1)
		const paused = await firstInstance.wait(submitted.operationId)
		expect(paused.ok, JSON.stringify(paused)).toBe("paused")
		if (paused.ok !== "paused") {
			throw new Error("Expected paused turn.")
		}
		const toolUseId = paused.calls[0]?.tool_use_id
		expect(typeof toolUseId).toBe("string")
		expect(readExecutions).toBe(0)

		// Simulate Durable Object restart by opening a fresh HarnessLifecycle over the same storage.
		const restarted = openLifecycle()
		const answered = await restarted.answer(toolUseId ?? "", {
			type: "confirmation",
			allow: true,
			deny_message: "",
		})
		expect(answered).toBe("delivered")

		const completed = await restarted.wait(submitted.operationId)
		expect(completed.ok).toBe(true)
		if (completed.ok !== true) {
			throw new Error("Expected completed turn.")
		}
		expect(completed.reply.text).toBe("Approved: Service healthy")
		expect(readExecutions).toBe(1)
		expect(stepCalls).toBe(2)

		// Re-waiting after settlement returns the exact durable outcome without re-dispatching.
		const replayed = await restarted.wait(submitted.operationId)
		expect(replayed).toEqual(completed)
		expect(readExecutions).toBe(1)
		expect(stepCalls).toBe(2)

		// Abort cancels a paused turn durably so re-waiting returns TurnInterrupted.
		const toAbort = await restarted.submit("Read the service report.")
		const abortPaused = await restarted.wait(toAbort.operationId)
		expect(abortPaused.ok).toBe("paused")
		const aborted = await restarted.abort(toAbort.operationId)
		expect(aborted).toBe(true)
		const afterAbort = await restarted.wait(toAbort.operationId)
		expect(afterAbort.ok).toBe(false)
		if (afterAbort.ok === false) {
			expect(afterAbort.error._tag).toBe("TurnInterrupted")
		}

		// Reset wipes session storage cleanly and starts back at turn 1.
		await restarted.reset()
		const fresh = await restarted.submit("Reset check")
		expect(fresh.turn).toBe(1)
		const freshOutcome = await restarted.wait(fresh.operationId)
		expect(freshOutcome.ok).toBe(true)
		if (freshOutcome.ok === true) {
			expect(freshOutcome.reply.text).toBe("Fresh after reset.")
		}
	})

	it("supports watch() cancellation with an AbortSignal", async () => {
		const state = makeMemoryState("sess_00000000000000000000000000000004")
		const hostPolicy = createStandaloneHostPolicy()
		const lifecycle = createHarnessLifecycle({
			state,
			open: (objectState) => ({
				harness: "custom",
				state: objectState,
				providerConfig: { env: {} },
				usage: hostPolicy.usage,
				workspace: () => ({
					declarations: () => Promise.resolve([]),
					enter: () => Promise.resolve(true),
					call: () => Promise.resolve({ content: [], isError: false }),
					saveToolResultFiles: () => Promise.resolve(true),
				}),
			}),
			defaults: { provider: "custom", modelId: "v1" },
		})

		const controller = new AbortController()
		const seen: Array<unknown> = []
		const watching = (async () => {
			for await (const packet of lifecycle.watch(undefined, { signal: controller.signal })) {
				seen.push(packet)
			}
		})()
		controller.abort()
		await watching
		expect(seen).toEqual([])
	})

	it("returns 404 on fetch when no native container relay lease is active", async () => {
		const state = makeMemoryState("sess_00000000000000000000000000000003")
		const hostPolicy = createStandaloneHostPolicy()
		const lifecycle = createHarnessLifecycle({
			state,
			open: (objectState) => ({
				harness: "custom",
				state: objectState,
				providerConfig: { env: {} },
				usage: hostPolicy.usage,
				workspace: () => ({
					declarations: () => Promise.resolve([]),
					enter: () => Promise.resolve(true),
					call: () => Promise.resolve({ content: [], isError: false }),
					saveToolResultFiles: () => Promise.resolve(true),
				}),
			}),
			defaults: { provider: "custom", modelId: "v1" },
		})

		const response = await lifecycle.fetch(
			new Request("http://checkfu-native.internal/v1/messages"),
		)
		expect(response.status).toBe(404)
	})
})
