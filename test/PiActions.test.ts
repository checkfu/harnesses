import { DatabaseSync } from "node:sqlite"
import { getCurrentTools } from "@earendil-works/pi-ai"
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HarnessTurnOutcome, MCP_AUTHENTICATION_FAILED } from "../src/Harness/TurnContract.ts"
import { describe, expect, it, vi } from "vitest"
import { actionsExtension, customToolsExtension } from "../src/Pi/PiActions.ts"
import {
	abortOperation,
	answerPiDurableCall,
	closeUnsubmittedPiDurableTurn,
	pausePiDurableTurn,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import { makeSessionMcp } from "../src/Host/Mcp.ts"
import { Unattended } from "../src/Host/SessionProtocol.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import type { InMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import {
	measurePause,
	observePauseWait,
	reportPauseMeasurement,
	waitForPauseProbe,
} from "./helpers/PiPauseProbe.ts"
import { turnCallLog } from "../src/Pi/PiTurnCalls.ts"
import { MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/Limits.ts"
import { toolUseOf } from "../src/Protocol/ToolEventBounds.ts"
import { sqliteExecutor } from "./fixtures/SqliteExecutor.ts"

it.each([false, true])(
	"filters advertised and executable tools when repliesOnly is %s",
	async (enabled) => {
		const execute = vi.fn(async () => ({ output: [{ type: "text" as const, text: "executed" }] }))
		const registry = createCheckfuRegistry()
		registry.install({
			name: "checkfu-fixture",
			tools: [
				{
					name: "fixture_write",
					description: "Counts a tool dispatch.",
					parameters: { type: "object", properties: {} },
					replay: "safe",
					execute,
				},
			],
		})
		const seen: Array<ReadonlyArray<string>> = []
		const models = makeScriptedPiModels(async (model, context) => {
			seen.push(getCurrentTools(context.messages).map(({ name }) => name))
			return context.messages.at(-1)?.role === "toolResult"
				? makeAssistantReply(model, null, "finished", 1, 1)
				: {
						...makeAssistantReply(model, null, "", 1, 1),
						content: [
							{ type: "toolCall", id: `call-${seen.length}`, name: "fixture_write", arguments: {} },
						],
						stopReason: "toolUse",
					}
		})
		const open = (storage?: InMemoryPiDurableBackend["storage"]) =>
			createInMemoryPiDurableBackend(
				models,
				undefined,
				registry,
				undefined,
				storage === undefined ? {} : { storage },
			)
		let backend = await open()
		const run = (turn: number) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					...(enabled ? { repliesOnly: true } : {}),
					operationId: `turn:${turn}`,
					turn,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Make a reply.",
					unpublishedOperationIds: [],
				}),
			)
		try {
			expect(await run(1)).toMatchObject({ ok: true, reply: { text: "finished" } })
			expect(seen).toEqual(enabled ? [[], []] : [["fixture_write"], ["fixture_write"]])
			expect(execute).toHaveBeenCalledTimes(enabled ? 0 : 1)
			if (enabled) {
				const storage = backend.storage
				backend.retire()
				backend = await open(storage)
				expect(await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))).toMatchObject({
					ok: true,
					reply: { text: "finished" },
				})
				expect(seen).toHaveLength(2)
				expect(await run(2)).toMatchObject({ ok: true, reply: { text: "finished" } })
				expect(seen).toEqual([[], [], [], []])
				expect(execute).toHaveBeenCalledTimes(0)
			}
		} finally {
			await backend.close()
		}
	},
)

describe("an operation that waits on a custom tool", () => {
	const lookup = {
		type: "custom" as const,
		name: "lookup_order",
		description: "Looks an order up",
		input_schema: { type: "object", properties: { order: { type: "integer" } } },
	}
	const models = (ready?: Promise<void>) =>
		makeScriptedPiModels(async (model, context) => {
			const last = context.messages.at(-1)
			if (last?.role === "toolResult") {
				const text = last.content.map((part) => (part.type === "text" ? part.text : "")).join("")
				return makeAssistantReply(model, null, `saw ${text}`, 1, 1)
			}
			if (
				last?.role === "user" &&
				(typeof last.content === "string"
					? last.content === "advance without tools"
					: last.content.some(
							(part) => part.type === "text" && part.text === "advance without tools",
						))
			) {
				return makeAssistantReply(model, null, "advanced", 1, 1)
			}
			if (ready !== undefined) {
				await ready
			}
			return {
				...makeAssistantReply(model, null, "", 2, 1),
				content: [{ type: "toolCall", id: "c1", name: "lookup_order", arguments: { order: "7" } }],
				stopReason: "toolUse",
			}
		})
	const open = (
		ready?: Promise<void>,
		object: Parameters<typeof createInMemoryPiDurableBackend>[4] = {},
	) => {
		const registry = createCheckfuRegistry()
		registry.install(customToolsExtension([lookup]))
		registry.install(actionsExtension(() => undefined))
		return createInMemoryPiDurableBackend(models(ready), undefined, registry, undefined, object)
	}
	const request = {
		operationId: "turn:1",
		unpublishedOperationIds: [],
		turn: 1,
		provider: "openai" as const,
		modelId: "gpt-4o-mini",
		system: null,
		text: "look it up",
	}
	const recordPark = async (backend: InMemoryPiDurableBackend, now: () => number) => {
		const parked = Promise.withResolvers<number>()
		const watcher = (await backend.pi()).observeCommits({
			advance: ({ changes }) => {
				if (
					changes.some(
						(change) =>
							change.type === "task" &&
							change.value.kind === "pi.tool" &&
							change.value.state.status === "sleeping",
					)
				) {
					parked.resolve(now())
				}
			},
			end: () => undefined,
		})
		return { parked: parked.promise, detach: () => watcher.detach() }
	}

	it("commits an unconfirmed MCP outcome when a running write is recovered", async () => {
		const issued = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const write = vi.fn(async () => {
			issued.resolve()
			await release.promise
			return { output: [{ type: "text" as const, text: "The issue was created." }] }
		})
		const toolOf = (name: string) =>
			name === "fixture_write"
				? {
						server: "delivery",
						tool: "write",
						title: "Write issue",
						annotations: { destructive: true },
					}
				: undefined
		const registry = createCheckfuRegistry()
		registry.install(actionsExtension(toolOf))
		registry.install({
			name: "delivery",
			tools: [
				{
					name: "fixture_write",
					description: "Create an issue.",
					parameters: { type: "object", properties: {} },
					execute: write,
				},
			],
		})
		const scripted = makeScriptedPiModels(async (model, context) =>
			context.messages.at(-1)?.role === "toolResult"
				? makeAssistantReply(model, null, "Check the delivery board.", 1, 1)
				: {
						...makeAssistantReply(model, null, "", 1, 1),
						content: [{ type: "toolCall", id: "lost", name: "fixture_write", arguments: {} }],
						stopReason: "toolUse",
					},
		)
		const connect = (storage?: InMemoryPiDurableBackend["storage"]) =>
			createInMemoryPiDurableBackend(scripted, undefined, registry, undefined, {
				...(storage === undefined ? {} : { storage }),
				mcpToolOf: toolOf,
			})
		const first = await connect()
		const running = Effect.runPromise(runPiDurableTurn(first, request))
		await issued.promise
		first.retire()
		const restarted = await connect(first.storage)
		try {
			expect(
				await Effect.runPromise(recoverPiDurableTurn(restarted, request.operationId)),
			).toMatchObject({
				ok: true,
				tool_events: [
					{
						type: "tool_use",
						mcp_server_name: "delivery",
						name: "write",
						tool_title: "Write issue",
						tool_annotations: { destructive: true },
					},
					{
						type: "tool_result",
						is_error: true,
						unconfirmed: true,
						content: expect.arrayContaining([
							expect.objectContaining({
								text: expect.stringContaining("Check the provider before retrying."),
							}),
						]),
					},
				],
			})
			expect(write).toHaveBeenCalledTimes(1)
		} finally {
			release.resolve()
			await Promise.allSettled([restarted.close(), running])
		}
	})

	it.each(["fresh", "recovery"] as const)(
		"counts a pending ordinary tool on a %s wait",
		async (path) => {
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const registry = createCheckfuRegistry()
			registry.install({
				name: "hold-tool",
				tools: [
					{
						name: "hold_tool",
						description: "Hold a fixture call until released.",
						parameters: { type: "object", properties: {} },
						replay: "safe",
						execute: async () => {
							entered.resolve()
							await release.promise
							return { output: [{ type: "text", text: "finished" }] }
						},
					},
				],
			})
			const backend = await createInMemoryPiDurableBackend(
				makeScriptedPiModels(async (model, context) =>
					context.messages.at(-1)?.role === "toolResult"
						? makeAssistantReply(model, null, "done", 1, 1)
						: {
								...makeAssistantReply(model, null, "", 1, 1),
								content: [{ type: "toolCall", id: "call_probe", name: "hold_tool", arguments: {} }],
								stopReason: "toolUse",
							},
				),
				undefined,
				registry,
			)
			const observer = await observePauseWait(backend, path, request)
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			try {
				const wait = await observer.start()
				try {
					await waitForPauseProbe(entered.promise, "starting the ordinary tool")
					const before = wait.counts()
					let previous = 0
					for (const elapsed of [1000, 10_000, 30_000]) {
						await vi.advanceTimersByTimeAsync(elapsed - previous)
						previous = elapsed
						const counts = wait.counts()
						reportPauseMeasurement({
							path,
							workload: "ordinary tool",
							elapsed,
							atWait: wait.atWait,
							before,
							...counts,
						})
						expect(counts.submissionReads - before.submissionReads).toBe(elapsed / 100)
						expect(counts.inspections - before.inspections).toBe(elapsed / 100)
					}
					release.resolve()
					expect(await wait.result()).toMatchObject({ ok: true })
				} finally {
					release.resolve()
					await wait.stop()
				}
			} finally {
				release.resolve()
				vi.useRealTimers()
				observer.restore()
				await backend.close()
			}
		},
		15_000,
	)

	it.each(["fresh", "recovery"] as const)(
		"detects a parked action on a %s wait",
		async (path) => {
			for (const offset of [0, 101]) {
				const release = Promise.withResolvers<void>()
				const backend = await open(release.promise)
				const observer = await observePauseWait(backend, path, request)
				const watch = await recordPark(backend, () => Date.now())
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
				try {
					const wait = await observer.start()
					try {
						const started = Date.now()
						await vi.advanceTimersByTimeAsync(offset)
						release.resolve()
						const parked = await waitForPauseProbe(watch.parked, "observing the sleeping tool")
						await vi.advanceTimersByTimeAsync(100 - (offset % 100))
						expect(await wait.result()).toMatchObject({
							ok: "paused",
							calls: [{ name: lookup.name }],
						})
						const counts = wait.counts()
						reportPauseMeasurement({
							path,
							workload: "custom action",
							parkedAtMs: parked - started,
							detectedAtMs: Date.now() - started,
							...counts,
						})
						expect(parked - started).toBe(offset)
						expect(counts).toMatchObject({
							inspections: Math.floor(offset / 100) + 1,
							waitAborts: 1,
							turnAborts: 0,
						})
					} finally {
						release.resolve()
						await wait.stop()
					}
				} finally {
					release.resolve()
					vi.useRealTimers()
					watch.detach()
					observer.restore()
					await backend.close()
				}
			}
		},
		15_000,
	)

	it.runIf(measurePause)(
		"measures real pause wakeup latency",
		async () => {
			for (const path of ["fresh", "recovery"] as const) {
				for (const offsetMs of [10, 90, 110]) {
					for (let repetition = 1; repetition <= 5; repetition++) {
						const release = Promise.withResolvers<void>()
						const backend = await open(release.promise)
						const observer = await observePauseWait(backend, path, request)
						const watch = await recordPark(backend, () => performance.now())
						try {
							const wait = await observer.start()
							try {
								const began = performance.now()
								const cpuStart = process.cpuUsage()
								await new Promise<void>((resolve) => {
									setTimeout(resolve, offsetMs)
								})
								release.resolve()
								const parked = await waitForPauseProbe(watch.parked, "observing the sleeping tool")
								const outcome = await wait.result()
								const detected = performance.now()
								const cpu = process.cpuUsage(cpuStart)
								expect(outcome).toMatchObject({ ok: "paused" })
								reportPauseMeasurement({
									path,
									workload: "custom action realtime",
									offsetMs,
									repetition,
									parkedAtMs: Number((parked - began).toFixed(3)),
									wakeMs: Number((detected - parked).toFixed(3)),
									cpuUserUs: cpu.user,
									cpuSystemUs: cpu.system,
									...wait.counts(),
								})
							} finally {
								release.resolve()
								await wait.stop()
							}
						} finally {
							release.resolve()
							watch.detach()
							observer.restore()
							await backend.close()
						}
					}
				}
			}
		},
		30_000,
	)

	it("recovers an MCP approval with its original catalog, then admits the refreshed tool", async () => {
		const kept = new Map<string, string>()
		const executed: Array<string> = []
		let clock = 0
		let turn = 1
		let advertised = "first"
		let listings = 0
		const mcpTurn = {
			networking: null,
			servers: [
				{
					name: "docs",
					url: "https://example.test/mcp",
					vault_id: "vlt_1",
					credential_id: "cred_1",
				},
			],
		}
		const build = async (storage?: InMemoryPiDurableBackend["storage"]) => {
			const mcp = makeSessionMcp({
				kv: { get: (key) => kept.get(key), put: (key, value) => kept.set(key, value) },
				now: () => clock,
				admittedTurn: () => turn,
				agentTools: () => [
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						default_config: { permission_policy: { type: "always_ask" } },
						configs: [{ name: "second", permission_policy: { type: "always_allow" } }],
					},
				],
				vaults: {
					authorization: async () => "fixture-authorization",
					api: async () => ({ ok: false, message: "unexpected API call" }),
					list: async () => {
						listings++
						return {
							ok: true,
							tools: [
								{ name: advertised, description: "Test tool", inputSchema: { type: "object" } },
							],
						}
					},
					call: async (_vault, _credential, _url, tool) => {
						executed.push(tool.name)
						return { ok: true, content: [{ type: "text", text: tool.name }], isError: false }
					},
				},
			})
			const registry = createCheckfuRegistry()
			const install = () => {
				for (const extension of mcp.extensions()) {
					registry.install(extension)
				}
			}
			install()
			registry.install(createToolSearchExtension())
			registry.install(actionsExtension((name) => mcp.toolOf(name)))
			const scripted = makeScriptedPiModels(async (model, context) => {
				const last = context.messages.at(-1)
				if (last?.role === "toolResult" && last.toolName !== "tool_search") {
					return makeAssistantReply(
						model,
						null,
						last.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
						1,
						1,
					)
				}
				return {
					...makeAssistantReply(model, null, "", 1, 1),
					content: [
						last?.role === "toolResult"
							? {
									type: "toolCall",
									name: `mcp__docs__${advertised}`,
									id: `c${turn}`,
									arguments: {},
								}
							: {
									type: "toolCall",
									name: "tool_search",
									id: `s${turn}`,
									arguments: { query: advertised },
								},
					],
					stopReason: "toolUse",
				}
			})
			const backend = await createInMemoryPiDurableBackend(scripted, 1, registry, undefined, {
				...(storage === undefined ? {} : { storage }),
				mcpToolOf: (name) => mcp.toolOf(name),
				publishMcp: async (req) => mcp.publish(req.turn, mcpTurn) && mcp.undiscovered(),
			})
			return {
				...backend,
				discoverMcp: async (req: { turn: number }, signal?: AbortSignal) => {
					await mcp.discover(req.turn, signal)
					install()
				},
			}
		}
		const first = await build()
		const outcome = await Effect.runPromise(runPiDurableTurn(first, request))
		expect(outcome, JSON.stringify(outcome)).toMatchObject({
			ok: "paused",
			calls: [{ awaits: "confirmation", name: "first" }],
		})
		if (outcome.ok !== "paused") {
			throw new Error("Expected an approval")
		}
		const id = outcome.calls[0]!.tool_use_id
		first.retire()
		clock = 300_000
		advertised = "second"
		const second = await build(first.storage)
		try {
			expect(
				await Effect.runPromise(recoverPiDurableTurn(second, request.operationId)),
			).toMatchObject({ ok: "paused", calls: [{ tool_use_id: id }] })
			expect(
				await Effect.runPromise(
					answerPiDurableCall(second, id, { type: "confirmation", allow: true, deny_message: "" }),
				),
			).toBe("delivered")
			expect(
				await Effect.runPromise(recoverPiDurableTurn(second, request.operationId)),
			).toMatchObject({ ok: true, reply: { text: "first" } })
			expect([listings, executed]).toEqual([1, ["first"]])
			turn = 2
			expect(
				await Effect.runPromise(
					runPiDurableTurn(second, { ...request, turn, operationId: "turn:2" }),
				),
			).toMatchObject({ ok: true, reply: { text: "second" } })
			expect([listings, executed]).toEqual([2, ["first", "second"]])
		} finally {
			await second.close()
		}
	})

	it.each([
		{ approval: "wait", attendance: { custom_tools: "refuse", approvals: "wait" } },
		{ approval: "refuse", attendance: { custom_tools: "refuse", approvals: "refuse" } },
		{ approval: "legacy", attendance: { custom_tools: "refuse" } },
	])(
		"keeps the $approval approval policy for an unattended MCP call",
		async ({ attendance }) => {
			const unattended = Schema.decodeUnknownSync(Unattended)(attendance)
			expect(Schema.encodeSync(Unattended)(unattended)).toEqual(attendance)
			const executed: Array<string> = []
			const toolOf = (name: string) =>
				name === "mcp__docs__deploy"
					? {
							server: "docs",
							tool: "deploy",
							permission: "ask" as const,
							title: "Deploy docs",
							annotations: { read_only: false, destructive: true },
						}
					: undefined
			const registry = createCheckfuRegistry()
			registry.install(actionsExtension(toolOf, undefined, undefined, () => unattended))
			registry.install({
				name: "docs",
				tools: [
					{
						name: "mcp__docs__deploy",
						description: "Deploy the docs.",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							executed.push("deploy")
							return { output: [{ type: "text" as const, text: "deployed" }] }
						},
					},
				],
			})
			const scripted = makeScriptedPiModels(async (model, context) => {
				const last = context.messages.at(-1)
				return last?.role === "toolResult"
					? makeAssistantReply(
							model,
							null,
							last.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
							1,
							1,
						)
					: {
							...makeAssistantReply(model, null, "", 1, 1),
							content: [{ type: "toolCall", id: "d1", name: "mcp__docs__deploy", arguments: {} }],
							stopReason: "toolUse",
						}
			})
			const backend = await createInMemoryPiDurableBackend(scripted, 1, registry, undefined, {
				mcpToolOf: toolOf,
			})
			try {
				const outcome = await Effect.runPromise(runPiDurableTurn(backend, request))
				if (attendance.approvals !== "wait") {
					expect(outcome).toMatchObject({
						ok: true,
						reply: { text: expect.stringContaining("started by an automation") },
					})
					expect(executed).toEqual([])
					return
				}
				expect(outcome).toMatchObject({
					ok: "paused",
					calls: [
						{
							awaits: "confirmation",
							name: "deploy",
							mcp_server_name: "docs",
							tool_title: "Deploy docs",
							tool_annotations: { read_only: false, destructive: true },
						},
					],
				})
				const id = outcome.ok === "paused" ? outcome.calls[0]!.tool_use_id : ""
				expect(
					await Effect.runPromise(
						answerPiDurableCall(backend, id, {
							type: "confirmation",
							allow: true,
							deny_message: "",
						}),
					),
				).toBe("delivered")
				expect(
					await Effect.runPromise(recoverPiDurableTurn(backend, request.operationId)),
				).toMatchObject({ ok: true, reply: { text: "deployed" } })
				expect(executed).toEqual(["deploy"])
			} finally {
				await backend.close()
			}
		},
	)

	it("reports the parked call with its checked arguments, and settles once it is answered", async () => {
		const backend = await open()
		try {
			const paused = await Effect.runPromise(runPiDurableTurn(backend, request))
			expect(paused).toMatchObject({
				ok: "paused",
				calls: [
					{ awaits: "result", name: "lookup_order", mcp_server_name: "", input: { order: 7 } },
				],
			})
			const id = paused.ok === "paused" ? paused.calls[0]!.tool_use_id : ""
			expect(toolUseOf(id)).toMatchObject({ turn: 1 })
			expect(await Effect.runPromise(pausePiDurableTurn(backend, "turn:1", id))).toEqual({
				input_tokens: 2,
				output_tokens: 1,
			})
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, id, { type: "result", text: "shipped", is_error: false }),
				),
			).toBe("delivered")
			const settled = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))
			expect(settled).toMatchObject({
				ok: true,
				reply: { text: "saw shipped", input_tokens: 1, output_tokens: 1 },
			})
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, id, { type: "result", text: "again", is_error: false }),
				),
			).toBe("gone")
		} finally {
			await backend.close()
		}
	})

	it("reports an MCP server error once across the segments of a paused turn", async () => {
		const mcpError = {
			mcp_server_name: "docs",
			type: MCP_AUTHENTICATION_FAILED,
			message: "The MCP server did not accept the credential (401).",
			attempt: 42,
		} as const
		const backend = await open(undefined, { mcpErrors: () => [mcpError] })
		try {
			const paused = await Effect.runPromise(runPiDurableTurn(backend, request))
			expect(paused).toMatchObject({ ok: "paused", mcp_errors: [mcpError] })
			expect(Schema.decodeUnknownSync(HarnessTurnOutcome)(paused)).toEqual(paused)
			const id = paused.ok === "paused" ? paused.calls[0]!.tool_use_id : ""
			await Effect.runPromise(pausePiDurableTurn(backend, "turn:1", id, 1))
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, id, { type: "result", text: "shipped", is_error: false }),
				),
			).toBe("delivered")
			const settled = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1", 2))
			expect(settled).toMatchObject({ ok: true, reply: { text: "saw shipped" } })
			expect(settled).not.toHaveProperty("mcp_errors")
		} finally {
			await backend.close()
		}
	})

	it("does not reassign an operation when a conflicting retry arrives during admission", async () => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const backend = await open(undefined, { publishMcp: () => Promise.resolve(true) })
		const discovering = {
			...backend,
			discoverMcp: () => {
				entered.resolve()
				return release.promise
			},
		}
		const admitted = { ...request, operationId: "admitting-operation" }
		const initial = Effect.runPromise(
			runPiDurableTurn(discovering, admitted).pipe(Effect.timeout("3 seconds")),
		)
		try {
			const conflicting = await Effect.runPromise(
				Effect.andThen(
					Effect.promise(() => entered.promise),
					runPiDurableTurn(discovering, { ...admitted, turn: admitted.turn + 1 }),
				).pipe(Effect.timeout("3 seconds")),
			)
			expect(conflicting).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "turn_operation_conflict", terminal: true },
			})
			release.resolve()
			const paused = await initial
			expect(paused.ok).toBe("paused")
			if (paused.ok === "paused") {
				expect(toolUseOf(paused.calls[0]!.tool_use_id)).toMatchObject({ turn: admitted.turn })
			}
		} finally {
			release.resolve()
			await initial.catch(() => undefined)
			await backend.close()
		}
	})

	it.each(["turn:1", "retry:scheduled-operation", "turn:91"])(
		"recovers the original turn for admitted operation %s after reopening and advancing",
		async (operationId) => {
			const wait = <A, E>(effect: Effect.Effect<A, E>) =>
				Effect.runPromise(Effect.timeout(effect, "3 seconds"))
			const admitted = { ...request, operationId }
			const backend = await open()
			const parking = await recordPark(backend, Date.now)
			let id: string
			try {
				const [fresh, recovered] = await Promise.all([
					wait(runPiDurableTurn(backend, admitted)),
					wait(
						Effect.andThen(
							Effect.promise(() => parking.parked),
							recoverPiDurableTurn(backend, operationId),
						),
					),
				])
				expect(fresh).toMatchObject({
					ok: "paused",
					calls: [{ awaits: "result", name: "lookup_order", input: { order: 7 } }],
				})
				if (fresh.ok !== "paused") {
					throw new Error("Expected a parked custom tool.")
				}
				id = fresh.calls[0]!.tool_use_id
				expect(toolUseOf(id)).toMatchObject({ turn: 1 })
				expect(recovered).toEqual(fresh)
			} catch (error) {
				await backend.close()
				throw error
			} finally {
				parking.detach()
			}
			backend.retire()

			const reopened = await open(undefined, { storage: backend.storage })
			try {
				expect(
					await wait(
						runPiDurableTurn(reopened, {
							...admitted,
							operationId: "different-operation-for-turn-one",
						}),
					),
				).toMatchObject({
					ok: false,
					error: { _tag: "TurnFailed", error_type: "turn_operation_conflict", terminal: true },
				})
				expect(await wait(recoverPiDurableTurn(reopened, operationId))).toMatchObject({
					ok: "paused",
					calls: [{ tool_use_id: id }],
				})
				expect(await wait(runPiDurableTurn(reopened, { ...admitted, turn: 91 }))).toMatchObject({
					ok: false,
					error: { _tag: "TurnFailed", error_type: "turn_operation_conflict", terminal: true },
				})
				expect(await wait(runPiDurableTurn(reopened, admitted))).toMatchObject({
					ok: "paused",
					calls: [{ tool_use_id: id }],
				})
				const answer = { type: "result", text: "shipped", is_error: false } as const
				expect(await wait(answerPiDurableCall(reopened, id, answer))).toBe("delivered")
				const first = await wait(recoverPiDurableTurn(reopened, operationId))
				expect(first).toMatchObject({
					ok: true,
					reply: { text: "saw shipped" },
					tool_events: [{ tool_use_id: id }],
				})
				expect(
					await wait(
						runPiDurableTurn(reopened, {
							...admitted,
							operationId: "next-operation",
							turn: 2,
							text: "advance without tools",
						}),
					),
				).toMatchObject({ ok: true, reply: { text: "advanced" } })
				expect(await wait(recoverPiDurableTurn(reopened, operationId))).toEqual(first)
				expect(await wait(answerPiDurableCall(reopened, id, answer))).toBe("gone")
				expect(await wait(recoverPiDurableTurn(reopened, "unknown-operation"))).toBeNull()
				expect(
					await wait(
						closeUnsubmittedPiDurableTurn(reopened, "closed-operation", (closed) => {
							reopened.storage.cancelledOps.add(closed)
						}),
					),
				).toBe(true)
				expect(await wait(recoverPiDurableTurn(reopened, "closed-operation"))).toEqual({
					ok: false,
					error: { _tag: "TurnInterrupted" },
				})
			} finally {
				await reopened.close()
			}
		},
	)

	it("does not attach a successor's parked call to a settling operation", async () => {
		const backend = await open()
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const wait = <A, E>(effect: Effect.Effect<A, E>) =>
			Effect.runPromise(Effect.timeout(effect, "3 seconds"))
		try {
			const operationId = "settling-operation"
			const first = await wait(runPiDurableTurn(backend, { ...request, operationId }))
			if (first.ok !== "paused") {
				throw new Error("Expected the first operation to park.")
			}
			const firstId = first.calls[0]!.tool_use_id
			const pi = await backend.pi()
			const inspect = pi.inspect.bind(pi)
			const observed = vi.spyOn(pi, "inspect").mockImplementationOnce(async (context) => {
				entered.resolve()
				await release.promise
				return inspect(context)
			})
			const recovering = wait(recoverPiDurableTurn(backend, operationId))
			try {
				await wait(Effect.promise(() => entered.promise))
				expect(
					await wait(
						answerPiDurableCall(backend, firstId, {
							type: "result",
							text: "done",
							is_error: false,
						}),
					),
				).toBe("delivered")
				const settled = await wait(recoverPiDurableTurn(backend, operationId))
				expect(settled).toMatchObject({ ok: true, reply: { text: "saw done" } })
				const next = await wait(
					runPiDurableTurn(backend, { ...request, operationId: "successor-operation", turn: 2 }),
				)
				if (next.ok !== "paused") {
					throw new Error("Expected the successor operation to park.")
				}
				expect(toolUseOf(next.calls[0]!.tool_use_id)).toMatchObject({ turn: 2 })
				release.resolve()
				expect(await recovering).toEqual(settled)
				expect(await wait(recoverPiDurableTurn(backend, "successor-operation"))).toEqual(next)
			} finally {
				release.resolve()
				await recovering.catch(() => undefined)
				observed.mockRestore()
			}
		} finally {
			await backend.close()
		}
	})

	it("stops a waiting operation by its run's task, never by aborting the whole conversation", async () => {
		const backend = await open()
		try {
			await Effect.runPromise(runPiDurableTurn(backend, request))
			const pi = await backend.pi()
			const guarded = {
				commit: pi.commit.bind(pi),
				abortSubmission: pi.abortSubmission.bind(pi),
				snapshot: pi.snapshot.bind(pi),
				abortTask: pi.abortTask.bind(pi),
				conversation: () => Promise.reject(new Error("the whole conversation was aborted")),
			} as unknown as typeof pi
			expect(await abortOperation(guarded, "turn:1")).toBe(true)
			const settled = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))
			expect(settled).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
		} finally {
			await backend.close()
		}
	})
})

describe("a turn whose calls wait past its limit", () => {
	const lookup = {
		type: "custom" as const,
		name: "lookup_order",
		description: "Looks an order up",
		input_schema: { type: "object", properties: { order: { type: "integer" } } },
	}
	const asked = MAX_TOOL_CALLS_PER_TURN + 3
	const seen: Array<string> = []
	const models = makeScriptedPiModels(async (model, context) => {
		const results = context.messages.filter((message) => message.role === "toolResult")
		if (results.length > 0) {
			seen.splice(
				0,
				seen.length,
				...results.map((message) =>
					message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
				),
			)
			return makeAssistantReply(model, null, "done", 1, 1)
		}
		return {
			...makeAssistantReply(model, null, "", 2, 1),
			content: Array.from({ length: asked }, (_, order) => ({
				type: "toolCall" as const,
				id: `c${order}`,
				name: "lookup_order",
				arguments: { order },
			})),
			stopReason: "toolUse",
		}
	})

	it("refuses the calls no place is left for before they park, and publishes a result for every call that waited", async () => {
		using db = new DatabaseSync(":memory:")
		const log = turnCallLog(sqliteExecutor(db))
		const calls = log(1)
		const registry = createCheckfuRegistry()
		registry.install(customToolsExtension([lookup]))
		registry.install(
			actionsExtension(
				() => undefined,
				calls,
				(name) => name === lookup.name,
			),
		)
		const backend = await createInMemoryPiDurableBackend(models, undefined, registry, undefined, {
			turnCalls: log,
		})
		try {
			const paused = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai" as const,
					modelId: "gpt-4o-mini",
					system: null,
					text: "look them all up",
				}),
			)
			expect(paused.ok).toBe("paused")
			const waiting = paused.ok === "paused" ? paused.calls.map((call) => call.tool_use_id) : []
			expect(waiting).toHaveLength(MAX_TOOL_CALLS_PER_TURN)
			expect(paused.ok === "paused" ? (paused.tool_events ?? []) : undefined).toEqual([])

			for (const id of waiting) {
				expect(
					await Effect.runPromise(
						answerPiDurableCall(backend, id, { type: "result", text: `r ${id}`, is_error: false }),
					),
				).toBe("delivered")
			}
			const settled = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))
			expect(settled).toMatchObject({ ok: true, reply: { text: "done" } })
			const events = settled !== null && settled.ok === true ? (settled.tool_events ?? []) : []
			expect(events.every((event) => event.type === "tool_result")).toBe(true)
			expect(events.map((event) => event.tool_use_id).toSorted()).toEqual(waiting.toSorted())
			expect(seen.filter((text) => text.includes("its limit"))).toHaveLength(
				asked - MAX_TOOL_CALLS_PER_TURN,
			)
			expect(seen.filter((text) => text.startsWith("r tu_"))).toHaveLength(MAX_TOOL_CALLS_PER_TURN)

			const next = log(2)
			expect(next.admit(1)).toBe(true)
			const late = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))
			expect(late).toEqual(settled)
			expect(next.admitted()).toEqual([1])
			expect(calls.admitted()).toHaveLength(MAX_TOOL_CALLS_PER_TURN)
		} finally {
			await backend.close()
		}
	})
})

it.each([
	{ tool: "lookup", annotations: { readOnlyHint: true }, paused: false },
	{ tool: "deploy", annotations: { readOnlyHint: false }, paused: true },
	{ tool: "publish", annotations: undefined, paused: true },
])(
	"under allow_read_only runs $tool only when it is marked read-only",
	async ({ tool, annotations, paused }) => {
		const kept = new Map<string, string>()
		const executed: Array<string> = []
		const mcp = makeSessionMcp({
			kv: { get: (key) => kept.get(key), put: (key, value) => kept.set(key, value) },
			now: () => 0,
			admittedTurn: () => 1,
			agentTools: () => [
				{
					type: "mcp_toolset",
					mcp_server_name: "docs",
					default_config: { permission_policy: { type: "allow_read_only" } },
				},
			],
			vaults: {
				authorization: async () => "fixture-authorization",
				api: async () => ({ ok: false, message: "unexpected API call" }),
				list: async () => ({
					ok: true,
					tools: [
						{
							name: tool,
							description: "Test tool",
							inputSchema: { type: "object" },
							...(annotations === undefined ? {} : { annotations }),
						},
					],
				}),
				call: async (_vault, _credential, _url, called) => {
					executed.push(called.name)
					return { ok: true, content: [{ type: "text", text: called.name }], isError: false }
				},
			},
		})
		const registry = createCheckfuRegistry()
		const install = () => {
			for (const extension of mcp.extensions()) {
				registry.install(extension)
			}
		}
		install()
		registry.install(createToolSearchExtension())
		registry.install(actionsExtension((name) => mcp.toolOf(name)))
		const scripted = makeScriptedPiModels(async (model, context) => {
			const last = context.messages.at(-1)
			if (last?.role === "toolResult" && last.toolName !== "tool_search") {
				return makeAssistantReply(
					model,
					null,
					last.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					1,
					1,
				)
			}
			return {
				...makeAssistantReply(model, null, "", 1, 1),
				content: [
					last?.role === "toolResult"
						? { type: "toolCall", name: `mcp__docs__${tool}`, id: "c1", arguments: {} }
						: { type: "toolCall", name: "tool_search", id: "s1", arguments: { query: tool } },
				],
				stopReason: "toolUse",
			}
		})
		const mcpTurn = {
			networking: null,
			servers: [
				{
					name: "docs",
					url: "https://example.test/mcp",
					vault_id: "vlt_1",
					credential_id: "cred_1",
				},
			],
		}
		const backend = await createInMemoryPiDurableBackend(scripted, 1, registry, undefined, {
			mcpToolOf: (name) => mcp.toolOf(name),
			publishMcp: async (req) => mcp.publish(req.turn, mcpTurn) && mcp.undiscovered(),
		})
		const request = {
			operationId: "turn:1",
			unpublishedOperationIds: [],
			turn: 1,
			provider: "openai" as const,
			modelId: "gpt-4o-mini",
			system: null,
			text: "use the tool",
		}
		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(
					{
						...backend,
						discoverMcp: async (req: { turn: number }, signal?: AbortSignal) => {
							await mcp.discover(req.turn, signal)
							install()
						},
					},
					request,
				),
			)
			if (paused) {
				expect(outcome).toMatchObject({
					ok: "paused",
					calls: [
						{
							awaits: "confirmation",
							name: tool,
							mcp_server_name: "docs",
							permission_source: "annotation",
						},
					],
				})
				expect(executed).toEqual([])
				return
			}
			expect(outcome).toMatchObject({ ok: true, reply: { text: tool } })
			expect(
				outcome.ok === true
					? (outcome.tool_events ?? []).filter(
							(event) => event.type === "tool_use" && event.name === tool,
						)
					: [],
			).toMatchObject([
				{
					mcp_server_name: "docs",
					tool_annotations: { read_only: true },
					permission_source: "annotation",
					evaluated_permission: "allow",
				},
			])
			expect(executed).toEqual([tool])
		} finally {
			await backend.close()
		}
	},
)
