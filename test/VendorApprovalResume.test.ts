import { describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import type * as Schema from "effect/Schema"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { NATIVE_HARNESS_SPECS } from "../src/Harness/Native/NativeSpecs.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"
import type { NativeStepDispatch, NativeStepResult, VendorHarness } from "../src/Protocol/Native.ts"
import { APPROVAL_AUTHORIZATION_CHANGED } from "../src/Protocol/ToolAuthorization.ts"
import type { ToolAuthorization } from "../src/Protocol/ToolAuthorization.ts"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"

const makeDurableStorage = () => {
	const db = new DatabaseSync(":memory:")
	const kv = new Map<string, unknown>()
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
			get: <A>(key: string) => kv.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				kv.set(key, structuredClone(value))
			},
			delete: (key: string) => kv.delete(key),
		},
		sql: {
			exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
				const rows = db.prepare(query).all(...(bindings as Array<string | number | null>))
				return { toArray: () => rows }
			},
		},
		transactionSync: <A>(fn: () => A) => fn(),
		sync: async () => {},
		list: async <A>({ prefix }: { prefix?: string } = {}) =>
			new Map(
				Array.from(kv.entries())
					.filter(([key]) => prefix === undefined || key.startsWith(prefix))
					.map(([key, value]) => [key, structuredClone(value) as A]),
			),
		getAlarm: async () => null,
		setAlarm: async () => {},
		deleteAlarm: async () => {},
	} as unknown as WorkerObjectState["storage"]
	return { storage, kv, callsFor }
}

const makeTurnRequest = (harness: VendorHarness, turn = 1): HarnessTurnRequest => ({
	harness,
	operationId: `turn:${turn}`,
	turn,
	provider: harness === "grok-build" ? "xai" : "google",
	modelId: harness === "grok-build" ? "grok-4" : "gemini-2.5-pro",
	system: "Use tools carefully.",
	text: "Send the deployment email to ops@example.com.",
	unpublishedOperationIds: [],
})

const makeBinding = (harness: VendorHarness) => ({
	format: "chat-completions" as const,
	provider: harness === "grok-build" ? "xai" : "google",
	model: harness === "grok-build" ? "grok-4" : "gemini-2.5-pro",
	endpoint: new URL("https://upstream.example.test/v1/chat/completions"),
	headers: { authorization: "Bearer host-secret-provider-key" },
})

const pricing = providerModelPrice("xai", "grok-4")

describe.each(["grok-build", "antigravity"] as const)(
	"%s approval resume across hold, DO eviction, and container replacement",
	(harness) => {
		const sessionField = harness === "grok-build" ? "grokSessionId" : "antigravityConversationId"
		const persistentKey = NATIVE_HARNESS_SPECS[harness].persistentSessionKey

		const createRuntime = (options: {
			readonly storage: WorkerObjectState["storage"]
			readonly callsFor: (turn: number) => ReturnType<typeof turnCalls>
			readonly currentAuthorization: () => ToolAuthorization
			readonly executeSideEffect: (
				args: Schema.JsonObject,
				authorization?: ToolAuthorization,
			) => Promise<string>
			readonly send: (step: NativeStepDispatch, signal: AbortSignal) => Promise<NativeStepResult>
		}) => {
			const turn = makeTurnRequest(harness)
			const actions = makeHarnessToolActions(options.storage, () => false, options.callsFor)
			const tools: HarnessToolHost = {
				list: async () => [
					{
						name: "mail__send_email",
						description: "Send an email.",
						parameters: {
							type: "object",
							properties: { to: { type: "string" }, body: { type: "string" } },
							required: ["to", "body"],
						},
					},
				],
				call: async (req, call, signal) =>
					actions.invoke(
						req,
						call,
						{
							name: "send_email",
							server: "mail",
							title: "Send Email",
							annotations: { destructive: true },
							permissionSource: "configured",
							awaits: "confirmation",
							authorization: options.currentAuthorization(),
							execute: async (args, _sig, _taskId, auth) => ({
								isError: false,
								content: [
									{
										type: "text",
										text: await options.executeSideEffect(args, auth),
									},
								],
							}),
						},
						signal,
					),
			}
			const relay = makeNativeRelay({
				storage: options.storage,
				session: "sess_vendor_resume",
				record: { begin: async () => {}, settle: async () => {} },
			})
			const driver = openNativeHarness({
				harness,
				binding: makeBinding(harness),
				pricing,
				send: options.send,
				ctx: {
					id: { name: "sess_vendor_resume" },
					storage: options.storage,
				} as unknown as WorkerObjectState,
				first: turn,
				tools,
				relay,
				history: () => [],
				restoreWorkspace: actions.restoreWorkspace,
				g2Native: { enabled: true, workspaceDir: "/workspace" },
			})
			return { driver, actions, turn }
		}

		it.each(["uninterrupted", "evicted-and-replaced"] as const)(
			"matches exact-once execution, preserved public tool identity, and host credential isolation (%s)",
			async (mode) => {
				const { storage, callsFor } = makeDurableStorage()
				const auth: ToolAuthorization = {
					vaultId: "vault_1",
					credentialId: "cred_mail",
					url: "https://mail.example.test/mcp",
					generation: "gen-v1",
				}
				const dispatches: Array<NativeStepDispatch> = []
				let containerInstance = 1
				let sideEffects = 0

				const makeSender = (instanceId: number) => async (step: NativeStepDispatch) => {
					dispatches.push(structuredClone(step))
					// Host-owned upstream credentials must never enter the container step dispatch.
					expect(JSON.stringify(step)).not.toContain("host-secret-provider-key")
					if (step.results.length === 0) {
						return {
							type: "tool_call" as const,
							id: "vendor_call_1",
							name: "mail__send_email",
							arguments: { to: "ops@example.com", body: "Deploy complete." },
							[sessionField]: `${harness}-sess-container-${instanceId}`,
						}
					}
					expect(step.results).toHaveLength(1)
					return {
						type: "reply" as const,
						text: `Delivered: ${step.results[0]?.text ?? ""}`,
						[sessionField]: `${harness}-sess-container-${instanceId}`,
					}
				}

				const executeSideEffect = async (
					args: Schema.JsonObject,
					approvedAuth?: ToolAuthorization,
				) => {
					sideEffects += 1
					expect(approvedAuth).toEqual(auth)
					return `sent-to:${String(args["to"])}`
				}

				const firstRuntime = createRuntime({
					storage,
					callsFor,
					currentAuthorization: () => auth,
					executeSideEffect,
					send: makeSender(containerInstance),
				})
				const { signal } = new AbortController()
				const paused = await firstRuntime.driver.settle(firstRuntime.turn, signal)
				expect(paused).toMatchObject({
					ok: "paused",
					calls: [
						{
							tool_use_id: "tu_1_1",
							awaits: "confirmation",
							name: "send_email",
							mcp_server_name: "mail",
							permission_source: "configured",
							input: { to: "ops@example.com", body: "Deploy complete." },
						},
					],
				})
				// Zero side effects while parked waiting for approval.
				expect(sideEffects).toBe(0)

				// Simulate DO eviction + brand-new container instance when mode === "evicted-and-replaced".
				if (mode === "evicted-and-replaced") {
					containerInstance = 2
				}
				const resumedRuntime =
					mode === "evicted-and-replaced"
						? createRuntime({
								storage,
								callsFor,
								currentAuthorization: () => auth,
								executeSideEffect,
								send: makeSender(containerInstance),
							})
						: firstRuntime

				// Answering before resuming records the confirmation on the persisted DO action row.
				expect(
					resumedRuntime.actions.answerCall("tu_1_1", {
						type: "confirmation",
						allow: true,
						deny_message: "",
					}),
				).toBe("delivered")

				const settled = await resumedRuntime.driver.settle(resumedRuntime.turn, signal)
				expect(settled).toMatchObject({
					ok: true,
					reply: { text: "Delivered: sent-to:ops@example.com" },
				})
				expect(sideEffects).toBe(1)
				expect(dispatches).toHaveLength(2)
				expect(dispatches[1]?.results).toEqual([
					{
						id: "vendor_call_1",
						name: "mail__send_email",
						arguments: { to: "ops@example.com", body: "Deploy complete." },
						text: "sent-to:ops@example.com",
						isError: false,
					},
				])

				// Replaying settle after another DO eviction never re-executes the tool or container step.
				const replayRuntime = createRuntime({
					storage,
					callsFor,
					currentAuthorization: () => auth,
					executeSideEffect,
					send: async () => {
						throw new Error("Container should not be invoked after turn settlement.")
					},
				})
				expect(await replayRuntime.driver.settle(replayRuntime.turn, signal)).toEqual(settled)
				expect(sideEffects).toBe(1)
			},
		)

		it("refuses execution with APPROVAL_AUTHORIZATION_CHANGED when credentials change while parked", async () => {
			const { storage, callsFor } = makeDurableStorage()
			let currentAuth: ToolAuthorization = {
				vaultId: "vault_1",
				credentialId: "cred_mail",
				url: "https://mail.example.test/mcp",
				generation: "gen-v1",
			}
			let sideEffects = 0
			const dispatches: Array<NativeStepDispatch> = []

			const send = async (step: NativeStepDispatch): Promise<NativeStepResult> => {
				dispatches.push(structuredClone(step))
				if (step.results.length === 0) {
					return {
						type: "tool_call",
						id: "vendor_call_auth",
						name: "mail__send_email",
						arguments: { to: "ops@example.com", body: "Rotate check." },
					}
				}
				return { type: "reply", text: `Resume saw error: ${step.results[0]?.text ?? ""}` }
			}

			const firstRuntime = createRuntime({
				storage,
				callsFor,
				currentAuthorization: () => currentAuth,
				executeSideEffect: async () => {
					sideEffects += 1
					return "should-not-run"
				},
				send,
			})
			const { signal } = new AbortController()
			const paused = await firstRuntime.driver.settle(firstRuntime.turn, signal)
			expect(paused).toMatchObject({ ok: "paused" })
			expect(sideEffects).toBe(0)

			// Credential is rotated / revoked while held across eviction.
			currentAuth = { ...currentAuth, generation: "gen-v2-revoked" }
			const resumedRuntime = createRuntime({
				storage,
				callsFor,
				currentAuthorization: () => currentAuth,
				executeSideEffect: async () => {
					sideEffects += 1
					return "should-not-run"
				},
				send,
			})
			expect(
				resumedRuntime.actions.answerCall("tu_1_1", {
					type: "confirmation",
					allow: true,
					deny_message: "",
				}),
			).toBe("delivered")

			const settled = await resumedRuntime.driver.settle(resumedRuntime.turn, signal)
			expect(sideEffects).toBe(0)
			expect(settled).toMatchObject({
				ok: true,
				reply: { text: expect.stringContaining(APPROVAL_AUTHORIZATION_CHANGED) },
			})
			expect(dispatches[1]?.results[0]).toMatchObject({
				id: "vendor_call_auth",
				isError: true,
				text: expect.stringContaining(APPROVAL_AUTHORIZATION_CHANGED),
			})
		})

		it("explicitly interrupts and resets persistent session state when a container dies mid-step without a receipt", async () => {
			const { storage, kv, callsFor } = makeDurableStorage()
			kv.set(persistentKey, `${harness}-existing-session`)
			const auth: ToolAuthorization = {
				vaultId: "vault_1",
				credentialId: "cred_mail",
				url: "https://mail.example.test/mcp",
				generation: "gen-v1",
			}

			const firstRuntime = createRuntime({
				storage,
				callsFor,
				currentAuthorization: () => auth,
				executeSideEffect: async () => "unused",
				send: async () => {
					// Simulate DO eviction while step is in flight (cursor stays "sending" with no receipt).
					throw new Error("Container connection lost")
				},
			})
			const controller = new AbortController()
			// Abort simulates DO eviction cutting the in-flight send before receipt arrives.
			controller.abort()
			const interrupted = await firstRuntime.driver.settle(firstRuntime.turn, controller.signal)
			expect(interrupted).toMatchObject({
				ok: false,
				error: { _tag: "TurnInterrupted" },
			})
			// Persistent vendor session key must be reset after an unsafe mid-step interruption.
			expect(kv.has(persistentKey)).toBe(false)
		})

		it("enforces bounded DO cursor request size and rejects oversized step state cleanly", async () => {
			const { storage, callsFor } = makeDurableStorage()
			const auth: ToolAuthorization = {
				vaultId: "vault_1",
				credentialId: "cred_mail",
				url: "https://mail.example.test/mcp",
				generation: "gen-v1",
			}
			let sends = 0
			const runtime = createRuntime({
				storage,
				callsFor,
				currentAuthorization: () => auth,
				executeSideEffect: async () => "ok",
				send: async () => {
					sends += 1
					return { type: "reply", text: "unexpected" }
				},
			})
			const oversizedTurn: HarnessTurnRequest = {
				...runtime.turn,
				system: "S".repeat(1_600_000),
			}
			const outcome = await runtime.driver.settle(oversizedTurn, new AbortController().signal)
			expect(outcome).toMatchObject({
				ok: false,
				error: {
					_tag: "TurnFailed",
					error_type: "native_harness_request_limit",
				},
			})
			expect(sends).toBe(0)
		})
	},
)
