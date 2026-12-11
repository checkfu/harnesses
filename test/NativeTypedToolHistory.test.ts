import type * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { once } from "node:events"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { afterEach, expect, it, vi } from "vitest"
import { createNativeStepServer } from "../container/src/StepServer.ts"
import { makeNativeContainer } from "../src/Harness/Native/NativeContainer.ts"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import { makeNativeModel } from "../src/Harness/Native/NativeModel.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { NATIVE_TOOL_HISTORY_KEY } from "../src/Harness/Native/NativeToolHistory.ts"
import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import {
	NATIVE_HARNESS_PORT,
	NATIVE_STEP_RECEIPTS,
	NATIVE_TOOL_HISTORY,
	managedStepPrompt,
} from "../src/Protocol/Native.ts"
import type {
	NativeStepDispatch,
	NativeStepRequest,
	NativeStepResult,
} from "../src/Protocol/Native.ts"

const memoryKv = () => {
	const values = new Map<string, unknown>()
	return {
		values,
		get: <A>(key: string) => values.get(key) as A | undefined,
		put: (key: string, value: unknown) => {
			values.set(key, value)
		},
		delete: (key: string) => values.delete(key),
	}
}

const servers: Array<Server> = []
const listen = async (server: Server) => {
	servers.push(server)
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("No test port.")
	}
	return `http://127.0.0.1:${address.port}`
}
afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve())
					server.closeAllConnections()
				}),
		),
	)
})

const runtime = RuntimeContext.of({
	Type: "test",
	id: "native-tool-history",
	env: {},
	get: () => Effect.undefined,
	set: (id) => Effect.succeed(id),
})
const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) =>
	Effect.runPromise(Effect.provideService(effect, RuntimeContext, runtime))

it.each(["codex", "claude-code", "grok-build", "antigravity"] as const)(
	"persists durable DO-backed typed cross-turn tool history for %s across eviction & container replacement without replaying unresolved calls",
	async (harness) => {
		const session = "sess_00000000000000000000000000000000"
		const model = "fixture/model"
		const kv = memoryKv()
		const storage = {
			kv,
			sql: { exec: () => [] },
			transactionSync: <A>(action: () => A) => action(),
			sync: async () => {},
			setAlarm: async () => {},
		}
		const signal = AbortSignal.timeout(10_000)
		const turn1 = {
			harness,
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: model,
			system: "Use lookup_order.",
			text: "Check order 42.",
			unpublishedOperationIds: [],
		}
		const execute = vi.fn(async (_req: unknown, call: { readonly id: string }) => ({
			kind: "result" as const,
			result: {
				content: [
					{
						type: "text" as const,
						text: call.id === "call_1" ? "Order #42: shipped" : "Tracking: TRK-99",
					},
				],
				isError: false,
			},
		}))
		const tools = {
			list: async () => [
				{
					name: "lookup_order",
					description: "Lookup order status.",
					parameters: { type: "object" as const, properties: {} },
				},
				{
					name: "lookup_tracking",
					description: "Lookup tracking number.",
					parameters: { type: "object" as const, properties: {} },
				},
			],
			call: execute,
		}
		const binding =
			harness === "claude-code"
				? {
						format: "anthropic-messages" as const,
						provider: "anthropic",
						model,
						endpoint: new URL("https://provider.test/v1/messages"),
						headers: {},
					}
				: harness === "codex"
					? {
							format: "openai-responses" as const,
							provider: "openai",
							model,
							endpoint: new URL("https://provider.test/v1/responses"),
							headers: {},
						}
					: {
							format: "chat-completions" as const,
							provider: "openrouter",
							model,
							endpoint: new URL("https://provider.test/v1/chat/completions"),
							headers: {},
						}

		// Turn 1: executes two tools in sequence and replies cleanly.
		let stepNum = 0
		const relay1 = makeNativeRelay({
			session,
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const driver1 = openNativeHarness({
			harness,
			binding,
			pricing: providerModelPrice("openai", model),
			ctx: { id: { name: session }, storage } as unknown as Parameters<
				typeof openNativeHarness
			>[0]["ctx"],
			first: turn1,
			tools,
			send: async (): Promise<NativeStepResult> => {
				stepNum += 1
				if (stepNum === 1) {
					return { type: "tool_call", id: "call_1", name: "lookup_order", arguments: { order: 42 } }
				}
				if (stepNum === 2) {
					return {
						type: "tool_call",
						id: "call_2",
						name: "lookup_tracking",
						arguments: { order: 42 },
					}
				}
				return { type: "reply", text: "Order 42 shipped with TRK-99." }
			},
			relay: relay1,
			history: () => [],
			restoreWorkspace: () => {},
		})
		const outcome1 = await driver1.settle(turn1, signal)
		expect(outcome1).toMatchObject({ ok: true, reply: { text: "Order 42 shipped with TRK-99." } })
		expect(kv.values.get(NATIVE_TOOL_HISTORY_KEY)).toBeDefined()

		// Turn 2 after eviction & container replacement: brand new relay & driver, NO container session!
		const turn2 = {
			...turn1,
			operationId: "turn:2",
			turn: 2,
			text: "Repeat the exact tracking ID from turn 1.",
		}
		let capturedTurn2Step: NativeStepDispatch | undefined
		const relay2 = makeNativeRelay({
			session,
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const driver2 = openNativeHarness({
			harness,
			binding,
			pricing: providerModelPrice("openai", model),
			ctx: { id: { name: session }, storage } as unknown as Parameters<
				typeof openNativeHarness
			>[0]["ctx"],
			first: turn1,
			tools,
			send: async (step): Promise<NativeStepResult> => {
				capturedTurn2Step = step
				return { type: "reply", text: "TRK-99" }
			},
			relay: relay2,
			history: () => [
				{ turn: 1, user: "Check order 42.", assistant: "Order 42 shipped with TRK-99." },
			],
			restoreWorkspace: () => {},
		})
		const outcome2 = await driver2.settle(turn2, signal)
		expect(outcome2).toMatchObject({ ok: true, reply: { text: "TRK-99" } })
		expect(capturedTurn2Step?.toolHistory).toEqual([
			{
				historyIndex: 0,
				results: [
					{
						id: "call_1",
						name: "lookup_order",
						arguments: { order: 42 },
						text: "Order #42: shipped",
						isError: false,
					},
					{
						id: "call_2",
						name: "lookup_tracking",
						arguments: { order: 42 },
						text: "Tracking: TRK-99",
						isError: false,
					},
				],
			},
		])

		// Verify managedStepPrompt preserves linkage, exact result content, and ordering for Grok & Antigravity.
		if (harness === "grok-build" || harness === "antigravity") {
			const prompt = JSON.parse(managedStepPrompt(capturedTurn2Step!))
			expect(prompt.historical_tool_calls).toEqual([
				{
					exchange_index: 0,
					tool_calls: [
						{
							id: "call_1",
							name: "lookup_order",
							arguments: { order: 42 },
							result: "Order #42: shipped",
							is_error: false,
						},
						{
							id: "call_2",
							name: "lookup_tracking",
							arguments: { order: 42 },
							result: "Tracking: TRK-99",
							is_error: false,
						},
					],
				},
			])
		}

		// Verify repliesOnly / unpublished turns withhold historical tools!
		const turn3Withheld = {
			...turn1,
			operationId: "turn:3",
			turn: 3,
			text: "Unpublished check.",
			unpublishedOperationIds: ["turn:1"],
		}
		let capturedTurn3Step: NativeStepDispatch | undefined
		const driver3 = openNativeHarness({
			harness,
			binding,
			pricing: providerModelPrice("openai", model),
			ctx: { id: { name: session }, storage } as unknown as Parameters<
				typeof openNativeHarness
			>[0]["ctx"],
			first: turn1,
			tools,
			send: async (step): Promise<NativeStepResult> => {
				capturedTurn3Step = step
				return { type: "reply", text: "ok" }
			},
			relay: relay2,
			history: () => [
				{ turn: 1, user: "Check order 42.", assistant: "Order 42 shipped with TRK-99." },
			],
			restoreWorkspace: () => {},
		})
		await driver3.settle(turn3Withheld, signal)
		expect(capturedTurn3Step?.toolHistory).toBeUndefined()
		expect(execute).toHaveBeenCalledTimes(2)
	},
)

it("reconstructs typed Anthropic tool_use + tool_result history prefix in NativeModel for Claude Code", async () => {
	const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
	const model = "claude-sonnet-4-6"
	const relay = makeNativeModel(
		{
			format: "anthropic-messages",
			provider: "anthropic",
			model,
			endpoint: new URL("https://api.anthropic.com/v1/messages"),
			headers: {},
			fetch: upstream,
		},
		{
			session: "sess_claude_history",
			turn: 2,
			model,
			pricing: providerModelPrice("anthropic", model),
			history: [
				{ role: "user", text: "Check order 42." },
				{ role: "assistant", text: "Order 42 shipped." },
			],
			toolHistory: [
				{
					historyIndex: 0,
					results: [
						{
							id: "toolu_01",
							name: "lookup_order",
							arguments: { order: 42 },
							text: "Order #42: shipped",
							isError: false,
						},
					],
				},
			],
			names: new Set<string>(),
			active: () => true,
			signal: AbortSignal.timeout(5000),
			record: { begin: async () => {}, settle: async () => {} },
			checkpoint: async () => {},
			observed: () => {},
		},
	)
	await relay(
		new Request("http://engine/v1/messages", {
			method: "POST",
			body: JSON.stringify({
				model,
				stream: true,
				max_tokens: 1024,
				messages: [{ role: "user", content: "What was the order status?" }],
			}),
		}),
	)
	expect(upstream).toHaveBeenCalledOnce()
	const payload = JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))
	expect(payload.messages).toEqual([
		{ role: "user", content: "Check order 42." },
		{
			role: "assistant",
			content: [{ type: "tool_use", id: "toolu_01", name: "lookup_order", input: { order: 42 } }],
		},
		{
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "Order #42: shipped" }],
		},
		{ role: "assistant", content: "Order 42 shipped." },
		{ role: "user", content: "What was the order status?" },
	])
})

it("handles bidirectional Worker-first and image-first rollout skew for native toolHistory", async () => {
	const controlToken = "tool-history-skew-token"
	const authorization = `Bearer ${controlToken}`
	const baseStep: NativeStepRequest = {
		harness: "codex",
		turn: 2,
		model: "gpt-5.4",
		instructions: "",
		input: "Follow up.",
		relayToken: "relay-tok",
		history: [
			{ role: "user", text: "Check order 42." },
			{ role: "assistant", text: "Order 42 shipped." },
		],
		toolHistory: [
			{
				historyIndex: 0,
				results: [
					{
						id: "call_1",
						name: "lookup_order",
						arguments: { order: 42 },
						text: "Shipped",
						isError: false,
					},
				],
			},
		],
		tools: [],
		results: [],
	}

	const makeWorker = async (origin: string) => {
		const storage = new Map([["native-machine-token", controlToken]])
		const fetchCapability = async (req: HttpClientRequest.HttpClientRequest) => {
			const res = await fetch(new URL(new URL(req.url).pathname, origin), {
				headers: { authorization: req.headers["authorization"] ?? "" },
			})
			return HttpClientResponse.fromWeb(req, res)
		}
		const probe = vi.fn((req: HttpClientRequest.HttpClientRequest) =>
			Effect.promise(() => fetchCapability(req)),
		)
		const submit = vi.fn<typeof fetch>((input, init) => {
			const target = new URL(String(input))
			return fetch(new URL(`${target.pathname}${target.search}`, origin), init)
		})
		const state = {
			raw: {
				id: { name: "fixture" },
				storage: { kv: storage },
				container: {
					getTcpPort: (port: number) => {
						expect(port).toBe(NATIVE_HARNESS_PORT)
						return { fetch: submit }
					},
				},
			},
		} as unknown as Cloudflare.DurableObjectState["Service"]
		const machine = {
			running: Effect.succeed(true),
			getTcpPort: () => Effect.succeed({ fetch: probe }),
			setInactivityTimeout: () => Effect.void,
			destroy: () => Effect.void,
		} as unknown as Cloudflare.ContainerClient
		return { native: await run(makeNativeContainer(state, machine)), submit }
	}

	// 1. Worker-first skew: old container does NOT advertise tool-history -> Worker strips toolHistory!
	let legacyReceivedBody: Schema.JsonObject | undefined
	const legacyOrigin = await listen(
		createServer((incoming, outgoing) => {
			void (async () => {
				if (incoming.headers.authorization !== authorization) {
					outgoing.writeHead(401).end()
					return
				}
				if (incoming.method === "GET" && incoming.url === "/capabilities") {
					outgoing
						.writeHead(200, { "content-type": "application/json" })
						.end(JSON.stringify({ protocol: [1, 1], features: [NATIVE_STEP_RECEIPTS] }))
					return
				}
				let raw = ""
				incoming.setEncoding("utf8")
				for await (const chunk of incoming) {
					raw += chunk
				}
				legacyReceivedBody = JSON.parse(raw) as Schema.JsonObject
				outgoing
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ type: "reply", text: "legacy ok", protocol: 1 }))
			})()
		}),
	)
	const workerToLegacy = await makeWorker(legacyOrigin)
	expect(await run(workerToLegacy.native.step(baseStep))).toEqual({
		type: "reply",
		text: "legacy ok",
	})
	expect(legacyReceivedBody?.["toolHistory"]).toBeUndefined()

	// 2. Modern-to-modern: new container advertises tool-history -> Worker sends toolHistory intact!
	const seenSteps: Array<NativeStepRequest> = []
	const modernOrigin = await listen(
		createNativeStepServer(controlToken, async (step) => {
			seenSteps.push(step)
			return { type: "reply", text: "modern ok" }
		}),
	)
	const workerToModern = await makeWorker(modernOrigin)
	expect(await run(workerToModern.native.step(baseStep))).toEqual({
		type: "reply",
		text: "modern ok",
	})
	expect(seenSteps[0]?.toolHistory).toEqual(baseStep.toolHistory)

	// 3. Image-first skew: old Worker omits toolHistory against new StepServer -> succeeds cleanly!
	const { toolHistory: _omit, ...legacyStep } = baseStep
	const imageFirstRes = await fetch(`${modernOrigin}/step`, {
		method: "POST",
		headers: { authorization, "content-type": "application/json" },
		body: JSON.stringify({ ...legacyStep, turn: 3, protocol: 1 }),
	})
	expect(imageFirstRes.status).toBe(200)
	expect(seenSteps[1]?.toolHistory).toBeUndefined()
	expect(NATIVE_TOOL_HISTORY).toBe("tool-history")
})
