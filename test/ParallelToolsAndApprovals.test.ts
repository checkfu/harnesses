import { DatabaseSync } from "node:sqlite"
import * as Effect from "effect/Effect"
import { describe, expect, it, vi } from "vitest"
import { harnessCapabilities } from "../src/Harness/Capabilities.ts"
import { openDeepSeek } from "../src/Harness/DeepSeek/DeepSeek.ts"
import { makeDeepSeekReceipts } from "../src/Harness/DeepSeek/RequestUsage.ts"
import { makeManagedToolHost } from "../src/Harness/ManagedToolHost.ts"
import { openCodeToolPauses } from "../src/Harness/OpenCodeToolPauses.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { actionsExtension } from "../src/Pi/PiActions.ts"
import {
	abortOperation,
	answerPiDurableCall,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"
import { UNATTENDED_APPROVAL_REFUSAL } from "../src/Protocol/SessionFields.ts"
import { APPROVAL_AUTHORIZATION_CHANGED } from "../src/Protocol/ToolAuthorization.ts"
import type { ToolAuthorization } from "../src/Protocol/ToolAuthorization.ts"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import type { InMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"
import { startScriptedMessagesServer } from "./fixtures/ScriptedMessagesServer.ts"

const makeMemoryStorage = () => {
	const db = new DatabaseSync(":memory:")
	const rows = new Map<string, unknown>()
	const callsByTurn = new Map<number, ReturnType<typeof turnCalls>>()
	const callsFor = (turn: number) => {
		let entry = callsByTurn.get(turn)
		if (entry === undefined) {
			entry = turnCalls()
			callsByTurn.set(turn, entry)
		}
		return entry
	}
	const storage = {
		kv: {
			get: <T>(key: string) => rows.get(key) as T | undefined,
			put: (key: string, value: unknown) => {
				rows.set(key, structuredClone(value))
			},
			delete: (key: string) => rows.delete(key),
		},
		sql: {
			exec: (query: string, ...bindings: ReadonlyArray<unknown>) =>
				db.prepare(query).all(...(bindings as Array<string | number | null>)),
		},
		setAlarm: async () => {},
		sync: async () => {},
		list: async <T>() => new Map<string, T>(),
		transactionSync: <T>(transaction: () => T) => transaction(),
	} as unknown as WorkerObjectState["storage"]
	return { storage, rows, callsFor }
}

describe("ManagedToolHost parallel propagation for MCP and OpenAPI tools", () => {
	it("sets parallel: true for read-only and always-allow non-destructive tools, never for ask, destructive, or custom tools", async () => {
		const { storage, callsFor } = makeMemoryStorage()
		const actions = makeHarnessToolActions(storage, () => false, callsFor)
		const host = makeManagedToolHost({
			workspace: [],
			executeWorkspace: async () => ({ isError: false, content: [] }),
			actions,
			saveFiles: async () => true,
			createMcp: () => ({
				publish: () => true,
				discover: async () => {},
				mcpErrors: () => [],
				managedTools: () => [
					{
						name: "docs__get_page",
						publicName: "get_page",
						server: "docs",
						description: "Read a page (MCP read_only).",
						parameters: { type: "object", properties: {} },
						outputSchema: undefined,
						permission: "allow",
						permissionSource: "annotation",
						annotations: { read_only: true },
						execute: async () => ({
							ok: true,
							isError: false,
							content: [{ type: "text", text: "page" }],
						}),
					},
					{
						name: "crm__get_contact",
						publicName: "get_contact",
						server: "crm",
						description: "Read a contact (OpenAPI GET under allow_read_only).",
						parameters: { type: "object", properties: {} },
						outputSchema: undefined,
						permission: "allow",
						permissionSource: "method",
						execute: async () => ({
							ok: true,
							isError: false,
							content: [{ type: "text", text: "contact" }],
						}),
					},
					{
						name: "metrics__query",
						publicName: "query",
						server: "metrics",
						description: "Always-allow non-destructive tool.",
						parameters: { type: "object", properties: {} },
						outputSchema: undefined,
						permission: "allow",
						permissionSource: "configured",
						execute: async () => ({
							ok: true,
							isError: false,
							content: [{ type: "text", text: "ok" }],
						}),
					},
					{
						name: "mail__send",
						publicName: "send",
						server: "mail",
						description: "Approval-gated write tool.",
						parameters: { type: "object", properties: {} },
						outputSchema: undefined,
						permission: "ask",
						permissionSource: "default",
						execute: async () => ({
							ok: true,
							isError: false,
							content: [{ type: "text", text: "sent" }],
						}),
					},
					{
						name: "db__drop_table",
						publicName: "drop_table",
						server: "db",
						description: "Always-allow destructive tool stays exclusive.",
						parameters: { type: "object", properties: {} },
						outputSchema: undefined,
						permission: "allow",
						permissionSource: "configured",
						annotations: { destructive: true },
						execute: async () => ({
							ok: true,
							isError: false,
							content: [{ type: "text", text: "dropped" }],
						}),
					},
				],
			}),
		})

		const turn: HarnessTurnRequest = {
			harness: "deepseek",
			operationId: "turn:1",
			turn: 1,
			provider: "deepseek",
			modelId: "deepseek-flash",
			system: null,
			text: "Check tools.",
			unpublishedOperationIds: [],
			mcp: { servers: [], networking: null },
			tools: JSON.stringify([
				{
					type: "custom",
					name: "client_lookup",
					description: "Client custom tool.",
					input_schema: { type: "object", properties: {} },
				},
			]),
		}

		const listed = await host.list(turn, new AbortController().signal)
		const byName = new Map(listed.map((tool) => [tool.name, tool]))
		expect(byName.get("docs__get_page")?.parallel).toBe(true)
		expect(byName.get("crm__get_contact")?.parallel).toBe(true)
		expect(byName.get("metrics__query")?.parallel).toBe(true)
		expect(byName.get("mail__send")?.parallel).toBeUndefined()
		expect(byName.get("db__drop_table")?.parallel).toBeUndefined()
		expect(byName.get("client_lookup")?.parallel).toBeUndefined()
	})
})

describe("DeepSeek parallel tools and held approvals", () => {
	const baseTurn: HarnessTurnRequest = {
		harness: "deepseek",
		operationId: "turn:1",
		turn: 1,
		provider: "deepseek",
		modelId: "deepseek-flash",
		system: null,
		text: "Run both tools.",
		unpublishedOperationIds: [],
		mcp: { servers: [], networking: null },
	}

	it("overlaps two read-only MCP/OpenAPI tools concurrently in one model response with preserved per-call identity", async () => {
		const { storage, callsFor } = makeMemoryStorage()
		const actions = makeHarnessToolActions(storage, () => false, callsFor)

		let inFlight = 0
		let maxInFlight = 0
		const bothStarted = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()

		const runRead = async (label: string) => {
			inFlight += 1
			maxInFlight = Math.max(maxInFlight, inFlight)
			if (inFlight === 2) {
				bothStarted.resolve()
			}
			await release.promise
			inFlight -= 1
			return {
				ok: true as const,
				isError: false,
				content: [{ type: "text" as const, text: `read:${label}` }],
			}
		}

		const host = makeManagedToolHost({
			workspace: [],
			executeWorkspace: async () => ({ isError: false, content: [] }),
			actions,
			saveFiles: async () => true,
			createMcp: () => ({
				publish: () => true,
				discover: async () => {},
				mcpErrors: () => [],
				managedTools: () => [
					{
						name: "docs__read_a",
						publicName: "read_a",
						server: "docs",
						description: "Read A.",
						parameters: { type: "object", properties: { key: { type: "string" } } },
						outputSchema: undefined,
						permission: "allow",
						permissionSource: "annotation",
						annotations: { read_only: true },
						execute: async (args) => runRead(String(args["key"])),
					},
					{
						name: "api__get_b",
						publicName: "get_b",
						server: "api",
						description: "Read B.",
						parameters: { type: "object", properties: { key: { type: "string" } } },
						outputSchema: undefined,
						permission: "allow",
						permissionSource: "method",
						execute: async (args) => runRead(String(args["key"])),
					},
				],
			}),
		})

		const provider = await startScriptedMessagesServer(({ body }) =>
			body.includes('"tool_use_id":"call_a"') && body.includes('"tool_use_id":"call_b"')
				? { text: "Both reads finished concurrently." }
				: {
						tools: [
							{ id: "call_a", name: "docs__read_a", input: { key: "alpha" } },
							{ id: "call_b", name: "api__get_b", input: { key: "beta" } },
						],
					},
		)

		try {
			const driver = await openDeepSeek({
				ctx: { storage },
				first: baseTurn,
				tools: host,
				recoverTool: async () => undefined,
				toolLimitReached: () => false,
				apiKey: "fixture",
				baseUrl: provider.baseUrl,
				usage: {
					session: "sess_ds_parallel",
					receipts: makeDeepSeekReceipts(storage, {
						begin: async () => {},
						settle: async () => {},
					}),
				},
			})
			const { signal } = new AbortController()
			await driver.submit(baseTurn, signal)
			const settlePromise = driver.settle(baseTurn, signal)
			await bothStarted.promise
			expect(maxInFlight).toBe(2)
			release.resolve()

			const settled = await settlePromise
			expect(settled).toMatchObject({
				ok: true,
				reply: { text: "Both reads finished concurrently." },
			})
			expect(provider.calls).toHaveLength(2)
			expect(provider.calls[1]?.body).toContain('"tool_use_id":"call_a"')
			expect(provider.calls[1]?.body).toContain("read:alpha")
			expect(provider.calls[1]?.body).toContain('"tool_use_id":"call_b"')
			expect(provider.calls[1]?.body).toContain("read:beta")
		} finally {
			await provider.close()
		}
	})

	it("handles mixed allowed read + held write, independent allow/deny across DO restart, revocation, unattended refusal, and cancellation with zero early side effects", async () => {
		const { storage, callsFor } = makeMemoryStorage()
		const cancelledOps = new Set<string>()
		let writeACount = 0
		let writeBCount = 0
		let readCount = 0
		let authGen = "gen-1"

		const makeEnv = (turn: HarnessTurnRequest, baseUrl: string) => {
			const actions = makeHarnessToolActions(storage, (op) => cancelledOps.has(op), callsFor)
			const host = makeManagedToolHost({
				workspace: [],
				executeWorkspace: async () => ({ isError: false, content: [] }),
				actions,
				saveFiles: async () => true,
				createMcp: () => ({
					publish: () => true,
					discover: async () => {},
					mcpErrors: () => [],
					managedTools: () => [
						{
							name: "docs__read",
							publicName: "read",
							server: "docs",
							description: "Read doc.",
							parameters: { type: "object", properties: {} },
							outputSchema: undefined,
							permission: "allow",
							annotations: { read_only: true },
							execute: async () => {
								readCount += 1
								return {
									ok: true,
									isError: false,
									content: [{ type: "text", text: "doc-content" }],
								}
							},
						},
						{
							name: "mail__write_a",
							publicName: "write_a",
							server: "mail",
							description: "Write A.",
							parameters: { type: "object", properties: {} },
							outputSchema: undefined,
							permission: "ask",
							authorization: {
								vaultId: "v1",
								credentialId: "c1",
								url: "https://mail.example.test",
								generation: authGen,
							} satisfies ToolAuthorization,
							execute: async () => {
								writeACount += 1
								return { ok: true, isError: false, content: [{ type: "text", text: "wrote-A" }] }
							},
						},
						{
							name: "mail__write_b",
							publicName: "write_b",
							server: "mail",
							description: "Write B.",
							parameters: { type: "object", properties: {} },
							outputSchema: undefined,
							permission: "ask",
							execute: async () => {
								writeBCount += 1
								return { ok: true, isError: false, content: [{ type: "text", text: "wrote-B" }] }
							},
						},
					],
				}),
			})
			return {
				actions,
				open: () =>
					openDeepSeek({
						ctx: { storage },
						first: turn,
						tools: host,
						recoverTool: async () => undefined,
						toolLimitReached: () => false,
						apiKey: "fixture",
						baseUrl,
						usage: {
							session: "sess_ds_approvals",
							receipts: makeDeepSeekReceipts(storage, {
								begin: async () => {},
								settle: async () => {},
							}),
						},
					}),
			}
		}

		// Scenario 1: 1 allowed read + 2 approval-gated writes in one response; independent allow(A) + deny(B) across DO restart.
		const provider = await startScriptedMessagesServer(({ body }) => {
			if (body.includes("turn4-cancel")) {
				return { tool: "mail__write_a", id: "w_cancel", input: {} }
			}
			if (body.includes("turn3-revoked")) {
				return body.includes('"tool_use_id":"w_rev"')
					? { text: "Revocation observed." }
					: { tool: "mail__write_a", id: "w_rev", input: {} }
			}
			if (body.includes("turn2-unattended")) {
				return body.includes('"tool_use_id":"w_unatt"')
					? { text: "Unattended refused." }
					: { tool: "mail__write_a", id: "w_unatt", input: {} }
			}
			if (body.includes('"tool_use_id":"w_a"') && body.includes('"tool_use_id":"w_b"')) {
				return { text: "Turn 1 complete." }
			}
			return {
				tools: [
					{ id: "r_1", name: "docs__read", input: {} },
					{ id: "w_a", name: "mail__write_a", input: {} },
					{ id: "w_b", name: "mail__write_b", input: {} },
				],
			}
		})

		try {
			const { signal } = new AbortController()
			const env1 = makeEnv(baseTurn, provider.baseUrl)
			const driver1 = await env1.open()
			await driver1.submit(baseTurn, signal)
			const paused1 = await driver1.settle(baseTurn, signal)
			expect(paused1).toMatchObject({ ok: "paused" })
			// Read ran once; neither approval-gated write had any early side effect.
			expect(readCount).toBe(1)
			expect(writeACount).toBe(0)
			expect(writeBCount).toBe(0)

			// Approve write_a after DO restart, then deny write_b when it parks (or if parked together).
			const pausedCalls = paused1 !== null && paused1.ok === "paused" ? paused1.calls : []
			expect(pausedCalls.length).toBeGreaterThanOrEqual(1)

			let currentPaused = pausedCalls
			let resumedEnv = makeEnv(baseTurn, provider.baseUrl)
			let resumedDriver = await resumedEnv.open()
			let settled1: Awaited<ReturnType<typeof resumedDriver.settle>> = null
			for (let step = 0; step < 3; step += 1) {
				for (const parked of currentPaused) {
					expect(
						resumedEnv.actions.answerCall(parked.tool_use_id, {
							type: "confirmation",
							allow: parked.name === "write_a",
							deny_message: parked.name === "write_b" ? "Denied B." : "",
						}),
					).toBe("delivered")
				}
				resumedEnv = makeEnv(baseTurn, provider.baseUrl)
				resumedDriver = await resumedEnv.open()
				await resumedDriver.submit(baseTurn, signal)
				settled1 = await resumedDriver.settle(baseTurn, signal)
				if (settled1 !== null && settled1.ok === "paused") {
					currentPaused = settled1.calls
					continue
				}
				break
			}
			expect(settled1).toMatchObject({ ok: true, reply: { text: "Turn 1 complete." } })
			expect(readCount).toBe(1)
			expect(writeACount).toBe(1)
			expect(writeBCount).toBe(0)
			expect(provider.calls.at(-1)?.body).toContain("wrote-A")
			expect(provider.calls.at(-1)?.body).toContain("Denied B.")

			// Scenario 2: Unattended mode refuses approval-gated write with 0 executions.
			const turn2: HarnessTurnRequest = {
				...baseTurn,
				operationId: "turn:2",
				turn: 2,
				text: "turn2-unattended",
				unattended: { approvals: "refuse", custom_tools: "refuse" },
			}
			const env2 = makeEnv(turn2, provider.baseUrl)
			const driver2 = await env2.open()
			await driver2.submit(turn2, signal)
			const settled2 = await driver2.settle(turn2, signal)
			expect(settled2).toMatchObject({ ok: true, reply: { text: "Unattended refused." } })
			expect(writeACount).toBe(1)
			expect(provider.calls.at(-1)?.body).toContain(UNATTENDED_APPROVAL_REFUSAL)

			// Scenario 3: Authorization revocation while held executes 0 side effects.
			const turn3: HarnessTurnRequest = {
				...baseTurn,
				operationId: "turn:3",
				turn: 3,
				text: "turn3-revoked",
			}
			const env3 = makeEnv(turn3, provider.baseUrl)
			const driver3 = await env3.open()
			await driver3.submit(turn3, signal)
			const paused3 = await driver3.settle(turn3, signal)
			expect(paused3).toMatchObject({ ok: "paused" })
			const parked3 = paused3 !== null && paused3.ok === "paused" ? paused3.calls[0] : undefined
			expect(parked3).toBeDefined()
			authGen = "gen-2-revoked"
			const env3Resumed = makeEnv(turn3, provider.baseUrl)
			expect(
				env3Resumed.actions.answerCall(parked3!.tool_use_id, {
					type: "confirmation",
					allow: true,
					deny_message: "",
				}),
			).toBe("delivered")
			const driver3Resumed = await env3Resumed.open()
			await driver3Resumed.submit(turn3, signal)
			const settled3 = await driver3Resumed.settle(turn3, signal)
			expect(settled3).toMatchObject({ ok: true, reply: { text: "Revocation observed." } })
			expect(writeACount).toBe(1)
			expect(provider.calls.at(-1)?.body).toContain(APPROVAL_AUTHORIZATION_CHANGED)

			// Scenario 4: Cancellation while held prevents answering or executing.
			const turn4: HarnessTurnRequest = {
				...baseTurn,
				operationId: "turn:4",
				turn: 4,
				text: "turn4-cancel",
			}
			const env4 = makeEnv(turn4, provider.baseUrl)
			const driver4 = await env4.open()
			await driver4.submit(turn4, signal)
			const paused4 = await driver4.settle(turn4, signal)
			expect(paused4).toMatchObject({ ok: "paused" })
			const parked4 = paused4 !== null && paused4.ok === "paused" ? paused4.calls[0] : undefined
			expect(parked4).toBeDefined()
			cancelledOps.add(turn4.operationId)
			await driver4.abort(turn4.operationId)
			expect(
				env4.actions.answerCall(parked4!.tool_use_id, {
					type: "confirmation",
					allow: true,
					deny_message: "",
				}),
			).toBe("gone")
			expect(writeACount).toBe(1)
		} finally {
			await provider.close()
		}
	})
})

describe("Pi parallel tools and held approvals", () => {
	it("overlaps allowed reads, holds writes without early side effects, resolves independent allow/deny across restart, and respects unattended + cancellation", async () => {
		let inFlightReads = 0
		let maxInFlightReads = 0
		const bothReadsStarted = Promise.withResolvers<void>()
		const releaseReads = Promise.withResolvers<void>()
		let writeACount = 0
		let writeBCount = 0

		const makeRegistry = (unattended?: {
			readonly approvals: "wait" | "refuse"
			readonly custom_tools: "wait" | "refuse"
		}) => {
			const registry = createCheckfuRegistry()
			registry.install(
				actionsExtension(
					(name) => {
						if (name === "mcp_read_a" || name === "mcp_read_b") {
							return {
								server: "docs",
								tool: name,
								permission: "allow",
								annotations: { read_only: true },
							}
						}
						if (name === "mcp_write_a" || name === "mcp_write_b") {
							return {
								server: "mail",
								tool: name,
								permission: "ask",
								annotations: { destructive: true },
							}
						}
						return undefined
					},
					undefined,
					undefined,
					() => unattended,
				),
			)
			registry.install({
				name: "fixture-tools",
				tools: [
					{
						name: "mcp_read_a",
						description: "Read A",
						parameters: { type: "object", properties: {} },
						replay: "safe",
						execute: async () => {
							inFlightReads += 1
							maxInFlightReads = Math.max(maxInFlightReads, inFlightReads)
							if (inFlightReads === 2) {
								bothReadsStarted.resolve()
							}
							await releaseReads.promise
							inFlightReads -= 1
							return { output: [{ type: "text" as const, text: "pi-read-a" }] }
						},
					},
					{
						name: "mcp_read_b",
						description: "Read B",
						parameters: { type: "object", properties: {} },
						replay: "safe",
						execute: async () => {
							inFlightReads += 1
							maxInFlightReads = Math.max(maxInFlightReads, inFlightReads)
							if (inFlightReads === 2) {
								bothReadsStarted.resolve()
							}
							await releaseReads.promise
							inFlightReads -= 1
							return { output: [{ type: "text" as const, text: "pi-read-b" }] }
						},
					},
					{
						name: "mcp_write_a",
						description: "Write A",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							writeACount += 1
							return { output: [{ type: "text" as const, text: "pi-write-a-ok" }] }
						},
					},
					{
						name: "mcp_write_b",
						description: "Write B",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							writeBCount += 1
							return { output: [{ type: "text" as const, text: "pi-write-b-ok" }] }
						},
					},
				],
			})
			return registry
		}

		const scripted = makeScriptedPiModels(async (model, context) => {
			const last = context.messages.at(-1)
			if (last?.role === "toolResult") {
				const summary = context.messages
					.filter((m) => m.role === "toolResult")
					.map(
						(m) =>
							`${m.toolCallId}:${m.content.map((p) => (p.type === "text" ? p.text : "")).join("")}`,
					)
					.join("|")
				return makeAssistantReply(model, null, `done:${summary}`, 1, 1)
			}
			const userText =
				last?.role === "user"
					? typeof last.content === "string"
						? last.content
						: last.content.map((p) => (p.type === "text" ? p.text : "")).join("")
					: ""
			if (userText === "parallel-reads") {
				return {
					...makeAssistantReply(model, null, "", 1, 1),
					content: [
						{ type: "toolCall", id: "pr_a", name: "mcp_read_a", arguments: {} },
						{ type: "toolCall", id: "pr_b", name: "mcp_read_b", arguments: {} },
					],
					stopReason: "toolUse",
				}
			}
			if (
				userText === "two-writes" ||
				userText === "unattended-write" ||
				userText === "cancel-write"
			) {
				return {
					...makeAssistantReply(model, null, "", 1, 1),
					content: [
						{ type: "toolCall", id: "pw_a", name: "mcp_write_a", arguments: {} },
						{ type: "toolCall", id: "pw_b", name: "mcp_write_b", arguments: {} },
					],
					stopReason: "toolUse",
				}
			}
			return makeAssistantReply(model, null, "ok", 1, 1)
		})

		const open = (
			storage?: InMemoryPiDurableBackend["storage"],
			unattended?: {
				readonly approvals: "wait" | "refuse"
				readonly custom_tools: "wait" | "refuse"
			},
		) =>
			createInMemoryPiDurableBackend(
				scripted,
				undefined,
				makeRegistry(unattended),
				undefined,
				storage === undefined ? {} : { storage },
			)

		let backend = await open()
		try {
			// 1. Two allowed reads overlap concurrently.
			const turn1Promise = Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "parallel-reads",
					unpublishedOperationIds: [],
				}),
			)
			await bothReadsStarted.promise
			expect(maxInFlightReads).toBe(2)
			releaseReads.resolve()
			const turn1 = await turn1Promise
			expect(turn1).toMatchObject({
				ok: true,
				reply: { text: expect.stringContaining("pr_a:pi-read-a") },
			})
			expect(turn1).toMatchObject({
				ok: true,
				reply: { text: expect.stringContaining("pr_b:pi-read-b") },
			})

			// 2. Two approval-gated writes in one response: 0 early side effects, independent allow(A) & deny(B) across DO restart.
			const turn2 = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:2",
					turn: 2,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "two-writes",
					unpublishedOperationIds: [],
				}),
			)
			expect(turn2).toMatchObject({ ok: "paused" })
			expect(writeACount).toBe(0)
			expect(writeBCount).toBe(0)
			const parked2 = turn2.ok === "paused" ? turn2.calls : []
			expect(parked2).toHaveLength(2)
			expect(parked2.map((c) => c.name).sort()).toEqual(["mcp_write_a", "mcp_write_b"])

			// Simulate DO restart before answering.
			const persisted = backend.storage
			backend.retire()
			backend = await open(persisted)

			for (const call of parked2) {
				const answered = await Effect.runPromise(
					answerPiDurableCall(backend, call.tool_use_id, {
						type: "confirmation",
						allow: call.name === "mcp_write_a",
						deny_message: call.name === "mcp_write_b" ? "Pi denied B." : "",
					}),
				)
				expect(answered).toBe("delivered")
			}
			const resumed2 = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:2"))
			expect(resumed2).toMatchObject({
				ok: true,
				reply: { text: expect.stringContaining("pi-write-a-ok") },
			})
			expect(resumed2).toMatchObject({
				ok: true,
				reply: { text: expect.stringContaining("Pi denied B.") },
			})
			expect(writeACount).toBe(1)
			expect(writeBCount).toBe(0)

			// 3. Cancellation while parked prevents any execution.
			const turn3 = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:3",
					turn: 3,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "cancel-write",
					unpublishedOperationIds: [],
				}),
			)
			expect(turn3).toMatchObject({ ok: "paused" })
			await abortOperation(await backend.pi(), "turn:3")
			const parked3 = turn3.ok === "paused" ? turn3.calls : []
			for (const call of parked3) {
				expect(
					await Effect.runPromise(
						answerPiDurableCall(backend, call.tool_use_id, {
							type: "confirmation",
							allow: true,
							deny_message: "",
						}),
					),
				).toBe("gone")
			}
			expect(writeACount).toBe(1)
			expect(writeBCount).toBe(0)
		} finally {
			await backend.close()
		}

		// 4. Unattended mode refuses held writes with 0 executions.
		const unattendedBackend = await open(undefined, {
			approvals: "refuse",
			custom_tools: "refuse",
		})
		try {
			const turn = await Effect.runPromise(
				runPiDurableTurn(unattendedBackend, {
					operationId: "turn:1",
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "unattended-write",
					unpublishedOperationIds: [],
				}),
			)
			expect(turn).toMatchObject({
				ok: true,
				reply: { text: expect.stringContaining(UNATTENDED_APPROVAL_REFUSAL) },
			})
			expect(writeACount).toBe(1)
			expect(writeBCount).toBe(0)
		} finally {
			await unattendedBackend.close()
		}
	})
})

describe("OpenCode multi-call held approvals, restart recovery, revocation, and cancellation", () => {
	it("parks two tool calls in one assistant message, resolves independent allow/deny across restart, and enforces revocation + cancellation", async () => {
		const { storage, callsFor } = makeMemoryStorage()
		const cancelledOps = new Set<string>()
		let writeACount = 0
		let writeBCount = 0
		let authGen = "gen-oc-1"

		const makeHost = () => {
			const actions = makeHarnessToolActions(storage, (op) => cancelledOps.has(op), callsFor)
			const host = makeManagedToolHost({
				workspace: [],
				executeWorkspace: async () => ({ isError: false, content: [] }),
				actions,
				saveFiles: async () => true,
				createMcp: () => ({
					publish: () => true,
					discover: async () => {},
					mcpErrors: () => [],
					managedTools: () => [
						{
							name: "mail__write_a",
							publicName: "write_a",
							server: "mail",
							description: "Write A",
							parameters: { type: "object", properties: {} },
							outputSchema: undefined,
							permission: "ask",
							authorization: {
								vaultId: "v1",
								credentialId: "c1",
								url: "https://mail.example.test",
								generation: authGen,
							},
							execute: async () => {
								writeACount += 1
								return { ok: true, isError: false, content: [{ type: "text", text: "oc-wrote-A" }] }
							},
						},
						{
							name: "mail__write_b",
							publicName: "write_b",
							server: "mail",
							description: "Write B",
							parameters: { type: "object", properties: {} },
							outputSchema: undefined,
							permission: "ask",
							execute: async () => {
								writeBCount += 1
								return { ok: true, isError: false, content: [{ type: "text", text: "oc-wrote-B" }] }
							},
						},
					],
				}),
			})
			return { actions, host }
		}

		const turn1: HarnessTurnRequest = {
			harness: "opencode",
			operationId: "turn:1",
			turn: 1,
			provider: "fixture",
			modelId: "fixture-model",
			system: null,
			text: "Run two writes.",
			unpublishedOperationIds: [],
			mcp: { servers: [], networking: null },
		}

		const signal = new AbortController().signal
		const stop = vi.fn(async () => true)
		const initial = makeHost()
		const pauses1 = openCodeToolPauses(storage, initial.host)
		await pauses1.prepare(turn1, signal, stop)

		const callA = { id: "asst-1:prov-a", name: "mail__write_a", arguments: {} }
		const callB = { id: "asst-1:prov-b", name: "mail__write_b", arguments: {} }
		const outA = await initial.host.call(turn1, callA, signal)
		const outB = await initial.host.call(turn1, callB, signal)
		expect(outA.kind).toBe("paused")
		expect(outB.kind).toBe("paused")
		expect(writeACount).toBe(0)
		expect(writeBCount).toBe(0)

		const markerA = pauses1.record(
			turn1.operationId,
			"prov-a",
			callA,
			outA.kind === "paused"
				? outA.action
				: (() => {
						throw new Error("expected paused")
					})(),
		)
		const markerB = pauses1.record(
			turn1.operationId,
			"prov-b",
			callB,
			outB.kind === "paused"
				? outB.action
				: (() => {
						throw new Error("expected paused")
					})(),
		)
		const parked = pauses1.park(turn1.operationId, [markerA, markerB], undefined)
		expect(parked.calls).toHaveLength(2)
		expect(parked.calls.map((c) => c.name)).toEqual(["write_a", "write_b"])

		// Simulate DO restart; answer A=allow, B=deny independently.
		const restarted = makeHost()
		expect(
			restarted.actions.answerCall(parked.calls[0]!.tool_use_id, {
				type: "confirmation",
				allow: true,
				deny_message: "",
			}),
		).toBe("delivered")
		expect(
			restarted.actions.answerCall(parked.calls[1]!.tool_use_id, {
				type: "confirmation",
				allow: false,
				deny_message: "OC denied B.",
			}),
		).toBe("delivered")

		const pauses2 = openCodeToolPauses(storage, restarted.host)
		const prepared = await pauses2.prepare(turn1, signal, stop)
		expect(prepared).toBeDefined()
		expect(writeACount).toBe(1)
		expect(writeBCount).toBe(0)

		const req = {
			messages: [
				{
					role: "tool" as const,
					content: [
						{
							type: "tool-result" as const,
							id: "prov-a",
							name: "mail__write_a",
							result: { type: "text" as const, value: markerA },
						},
						{
							type: "tool-result" as const,
							id: "prov-b",
							name: "mail__write_b",
							result: { type: "text" as const, value: markerB },
						},
					],
				},
			],
		}
		await pauses2.protect(req)
		expect(req.messages[0]?.content).toEqual([
			{
				type: "tool-result",
				id: "prov-a",
				name: "mail__write_a",
				result: { type: "text", value: "oc-wrote-A" },
			},
			{
				type: "tool-result",
				id: "prov-b",
				name: "mail__write_b",
				result: { type: "error", value: "The user denied this call: OC denied B." },
			},
		])

		// Turn 2: revocation blocks execution while held; cancellation blocks wake.
		const turn2: HarnessTurnRequest = {
			...turn1,
			operationId: "turn:2",
			turn: 2,
		}
		const revHost = makeHost()
		const pausesRev = openCodeToolPauses(storage, revHost.host)
		await pausesRev.prepare(turn2, signal, stop)
		const callRev = { id: "asst-2:prov-rev", name: "mail__write_a", arguments: {} }
		const outRev = await revHost.host.call(turn2, callRev, signal)
		expect(outRev.kind).toBe("paused")
		const markerRev = pausesRev.record(
			turn2.operationId,
			"prov-rev",
			callRev,
			outRev.kind === "paused"
				? outRev.action
				: (() => {
						throw new Error("expected paused")
					})(),
		)
		const parkedRev = pausesRev.park(turn2.operationId, [markerRev], undefined)
		authGen = "gen-oc-2-revoked"
		const revRestart = makeHost()
		expect(
			revRestart.actions.answerCall(parkedRev.calls[0]!.tool_use_id, {
				type: "confirmation",
				allow: true,
				deny_message: "",
			}),
		).toBe("delivered")
		const pausesRev2 = openCodeToolPauses(storage, revRestart.host)
		await pausesRev2.prepare(turn2, signal, stop)
		expect(writeACount).toBe(1)
		const revReq = {
			messages: [
				{
					role: "tool" as const,
					content: [
						{
							type: "tool-result" as const,
							id: "prov-rev",
							name: "mail__write_a",
							result: { type: "text" as const, value: markerRev },
						},
					],
				},
			],
		}
		await pausesRev2.protect(revReq)
		expect(revReq.messages[0]?.content[0]?.result).toMatchObject({
			type: "error",
			value: expect.stringContaining(APPROVAL_AUTHORIZATION_CHANGED),
		})

		// Cancellation prevents wake on protect().
		cancelledOps.add("turn:2")
		pausesRev2.cancel("turn:2")
		await expect(
			pausesRev2.protect({
				messages: [{ role: "user", id: "msg_turn-2", content: [{ type: "text", text: "wake" }] }],
			}),
		).rejects.toThrow("cancelled")
	})
})

describe("Capabilities matrix documents pinned parallel-tool and detached-wait constraints accurately", () => {
	it("reflects exact parallelTools and detachedWait capabilities for all harnesses", () => {
		expect(harnessCapabilities.pi.parallelTools).toBe(true)
		expect(harnessCapabilities.deepseek.parallelTools).toBe(true)
		expect(harnessCapabilities.opencode.parallelTools).toBe(true)
		expect(harnessCapabilities.custom.parallelTools).toBe(false)
		expect(harnessCapabilities.codex.parallelTools).toBe(true)
		expect(harnessCapabilities["claude-code"].parallelTools).toBe(true)
		expect(harnessCapabilities.antigravity.parallelTools).toBe(false)
		expect(harnessCapabilities["grok-build"].parallelTools).toBe(false)

		expect(harnessCapabilities.pi.detachedWait).toBe("exact")
		expect(harnessCapabilities.deepseek.detachedWait).toBe("exact")
		expect(harnessCapabilities.opencode.detachedWait).toBe("exact")
		expect(harnessCapabilities.custom.detachedWait).toBe("exact")
		expect(harnessCapabilities["claude-code"].detachedWait).toBe("exact")
		expect(harnessCapabilities.codex.detachedWait).toBe("exact")
		expect(harnessCapabilities.antigravity.detachedWait).toBe("note")
		expect(harnessCapabilities["grok-build"].detachedWait).toBe("note")
	})
})
