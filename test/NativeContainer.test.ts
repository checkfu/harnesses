import type * as Cloudflare from "@alchemy.run/cloudflare"
import type { ContainerStartupOptions } from "@cloudflare/workers-types"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { once } from "node:events"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { afterEach, expect, it, vi } from "vitest"
import { forwardedHarnessEnv } from "../container/src/HarnessEnv.ts"
import { createNativeStepServer } from "../container/src/StepServer.ts"
import { makeCloudflareNativeContainer } from "../src/Harness/Native/CloudflareNativeContainer.ts"
import { makeNativeContainer } from "../src/Harness/Native/NativeContainer.ts"
import {
	MAX_NATIVE_CAPABILITIES_BYTES,
	NATIVE_ANTIGRAVITY_G2,
	NATIVE_ANTIGRAVITY_LAZY_HEADER,
	NATIVE_ANTIGRAVITY_LAZY_TOOLS,
	NATIVE_HARNESS_PORT,
	NATIVE_REATTACH_HEADER,
	NATIVE_STEP_ID_HEADER,
	NATIVE_STEP_REATTACH,
	NATIVE_STEP_RECEIPT_HEADER,
	NATIVE_STEP_RECEIPTS,
	NATIVE_TOOL_HISTORY,
	NATIVE_CODEX_G2,
	NATIVE_CODEX_USER_IMAGES,
	NATIVE_GROK_G2,
	NATIVE_MANAGED_USER_IMAGES,
	NATIVE_CLAUDE_G2,
	NATIVE_CLAUDE_USER_IMAGES,
	NATIVE_PARALLEL_TOOL_PAUSES,
	NativeStepRequest,
	NativeStepResult,
	nativeStepId,
	nativeStepReceiptToken,
} from "../src/Protocol/Native.ts"

const controlToken = "native-protocol-fixture"
const authorization = `Bearer ${controlToken}`
const receiptToken = crypto.randomUUID()
const request = {
	harness: "codex",
	turn: 1,
	model: "gpt-5.4",
	instructions: "Use the order lookup tool.",
	input: "Look up order 42.",
	relayToken: "relay-fixture",
	history: [],
	tools: [{ name: "lookup", description: "Find an order.", parameters: {} }],
	results: [],
} satisfies NativeStepRequest
const call = {
	type: "tool_call",
	id: "lookup_42",
	name: "lookup",
	arguments: { order: 42 },
} as const
const toolResult = {
	id: call.id,
	name: call.name,
	arguments: call.arguments,
	text: "Found.",
	isError: false,
}
const reply = { type: "reply", text: "Order 42 was found." } as const
const resume = { ...request, results: [toolResult] }

const legacyEncode = Schema.encodeSync(Schema.fromJsonString(NativeStepRequest))
const legacyDecode = Schema.decodeUnknownSync(Schema.fromJsonString(NativeStepRequest), {
	onExcessProperty: "error",
})
const legacyResult = Schema.decodeUnknownSync(Schema.fromJsonString(NativeStepResult), {
	onExcessProperty: "error",
})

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

const post = (origin: string, step: NativeStepRequest, protocol?: number) =>
	fetch(`${origin}/step`, {
		method: "POST",
		headers: { authorization, "content-type": "application/json" },
		body: protocol === undefined ? legacyEncode(step) : JSON.stringify({ ...step, protocol }),
	})

const runtime = RuntimeContext.of({
	Type: "test",
	id: "native-step",
	env: {},
	get: () => Effect.undefined,
	set: (id) => Effect.succeed(id),
})
const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) =>
	Effect.runPromise(Effect.provideService(effect, RuntimeContext, runtime))

const makeWorker = async (origin: string, tcpFetch: typeof fetch = fetch) => {
	const storage = new Map([["native-machine-token", controlToken]])
	const fetchCapability = async (request: HttpClientRequest.HttpClientRequest) => {
		expect(request.method).toBe("GET")
		const response = await fetch(new URL(new URL(request.url).pathname, origin), {
			headers: { authorization: request.headers["authorization"] ?? "" },
		})
		return HttpClientResponse.fromWeb(request, response)
	}
	const probe = vi.fn((request: HttpClientRequest.HttpClientRequest) =>
		Effect.promise(() => fetchCapability(request)),
	)
	const submit = vi.fn<typeof fetch>((input, init) => {
		const target = new URL(String(input))
		return tcpFetch(new URL(`${target.pathname}${target.search}`, origin), init)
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
	return { native: await run(makeNativeContainer(state, machine)), probe, submit, storage }
}

it("starts raw Containers with egress and never retries an uncertain step", async () => {
	const storage = new Map<string, string>()
	const egress = {}
	let running = false
	let token = ""
	let configured = false
	const start = vi.fn((options?: ContainerStartupOptions) => {
		if (options?.env?.CHECKFU_NATIVE_CONTROL_TOKEN === undefined) {
			throw new Error("Missing control token.")
		}
		token = options.env.CHECKFU_NATIVE_CONTROL_TOKEN
		running = true
	})
	const interceptAllOutboundHttp = vi.fn(async () => {
		configured = true
	})
	const setInactivityTimeout = vi.fn(async () => {})
	const requests: Array<{ readonly method?: string; readonly url: string }> = []
	let unavailable = true
	const fetch = vi.fn(async (url: string, init?: RequestInit) => {
		requests.push({ ...(init?.method === undefined ? {} : { method: init.method }), url })
		expect(configured).toBe(true)
		expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`)
		if (url.endsWith("/capabilities")) {
			if (unavailable) {
				unavailable = false
				throw new Error("The port has not started.")
			}
			return Response.json({ protocol: [1, 1], features: [NATIVE_STEP_RECEIPTS] })
		}
		expect(storage.get("native-machine-token")).toBe(token)
		expect(new Headers(init?.headers).get(NATIVE_STEP_RECEIPT_HEADER)).toBe(receiptToken)
		throw new Error("The step response was lost after delivery.")
	})
	const container = {
		get running() {
			return running
		},
		start,
		interceptAllOutboundHttp,
		setInactivityTimeout,
		destroy: async () => {
			running = false
		},
		getTcpPort: (port: number) => {
			expect(port).toBe(NATIVE_HARNESS_PORT)
			return { fetch }
		},
	}
	const adapter = makeCloudflareNativeContainer({
		storage: {
			kv: {
				get: (key: string) => storage.get(key),
				put: (key: string, value: string) => storage.set(key, value),
				delete: (key: string) => storage.delete(key),
			},
		},
		container,
		egress,
		image: "native-test-image",
		instance: "standard-1",
	} as unknown as Parameters<typeof makeCloudflareNativeContainer>[0])
	await expect(
		adapter.step({
			...request,
			[nativeStepReceiptToken]: receiptToken,
		}),
	).rejects.toMatchObject({ reason: "step_refused" })
	expect(start).toHaveBeenCalledExactlyOnceWith({
		enableInternet: false,
		env: { CHECKFU_NATIVE_CONTROL_TOKEN: token },
		image: "native-test-image",
		instance: "standard-1",
	})
	expect(interceptAllOutboundHttp).toHaveBeenCalledExactlyOnceWith(egress)
	expect(setInactivityTimeout.mock.calls).toEqual([[30_000], [180_000], [30_000]])
	expect(requests).toEqual([
		{ url: "http://engine/capabilities" },
		{ url: "http://engine/capabilities" },
		{ method: "POST", url: "http://engine/step" },
	])
})

it("lets the strict legacy Worker run a tool and reply on the new container", async () => {
	const steps = vi.fn(async (step: NativeStepRequest) => (step.results.length === 0 ? call : reply))
	const complete = vi.fn(async () => {})
	const origin = await listen(createNativeStepServer(controlToken, steps, complete))
	expect((await fetch(`${origin}/capabilities`)).status).toBe(401)
	const advertised = await fetch(`${origin}/capabilities`, { headers: { authorization } })
	expect(advertised.status).toBe(200)
	expect(await advertised.json()).toEqual({
		protocol: [1, 1],
		features: [
			NATIVE_ANTIGRAVITY_LAZY_TOOLS,
			NATIVE_CODEX_USER_IMAGES,
			NATIVE_MANAGED_USER_IMAGES,
			NATIVE_CLAUDE_USER_IMAGES,
			NATIVE_CLAUDE_G2,
			NATIVE_CODEX_G2,
			NATIVE_GROK_G2,
			NATIVE_ANTIGRAVITY_G2,
			NATIVE_PARALLEL_TOOL_PAUSES,
			NATIVE_STEP_REATTACH,
			NATIVE_TOOL_HISTORY,
			NATIVE_STEP_RECEIPTS,
		],
	})
	expect((await post(origin, request, 2)).status).toBe(500)
	expect(steps).not.toHaveBeenCalled()

	const first = await post(origin, request)
	expect(first.status).toBe(200)
	expect(legacyResult(await first.text())).toEqual(call)
	expect((await post(origin, request)).status).toBe(409)
	const second = await post(origin, resume)
	expect(second.status).toBe(200)
	expect(legacyResult(await second.text())).toEqual(reply)
	expect(steps.mock.calls.map(([step]) => step)).toEqual([request, resume])
	expect(complete).not.toHaveBeenCalled()
})

it("uses the exact legacy body when the old container returns 404 to the probe", async () => {
	const requests: Array<string> = []
	const origin = await listen(
		createServer(
			(incoming, outgoing) =>
				void (async () => {
					if (incoming.headers.authorization !== authorization) {
						return outgoing.writeHead(401).end()
					}
					if (incoming.method !== "POST" || incoming.url !== "/step") {
						return outgoing.writeHead(404).end()
					}
					incoming.setEncoding("utf8")
					let body = ""
					for await (const chunk of incoming) {
						body += chunk
					}
					requests.push(body)
					const step = legacyDecode(body)
					return outgoing.end(JSON.stringify(step.results.length === 0 ? call : reply))
				})(),
		),
	)
	const { native, probe, submit, storage } = await makeWorker(origin)
	expect(await run(native.step({ ...request, [nativeStepReceiptToken]: receiptToken }))).toEqual(
		call,
	)
	expect(await run(native.step(resume))).toEqual(reply)
	expect(requests).toEqual([legacyEncode(request), legacyEncode(resume)])
	expect(probe).toHaveBeenCalledTimes(1)
	expect(submit).toHaveBeenCalledTimes(2)
	expect(new Headers(submit.mock.calls[0]?.[1]?.headers).has(NATIVE_STEP_RECEIPT_HEADER)).toBe(
		false,
	)
	expect([...storage]).toEqual([["native-machine-token", controlToken]])
})

it("negotiates lazy Antigravity tools only for large catalogs", async () => {
	const large = {
		...request,
		harness: "antigravity",
		tools: [{ name: "lookup", description: "x".repeat(32 * 1024), parameters: {} }],
	} satisfies NativeStepRequest
	const engine = vi.fn<
		(
			step: NativeStepRequest,
			signal: AbortSignal,
			lazyAntigravity?: boolean,
		) => Promise<NativeStepResult>
	>(async () => reply)
	const modern = await listen(createNativeStepServer(controlToken, engine))
	const legacy = await post(modern, large)
	expect(legacy.status).toBe(200)
	expect(legacyResult(await legacy.text())).toEqual(reply)
	const worker = await makeWorker(modern)
	const next = { ...large, turn: 2 }
	expect(await run(worker.native.step(next))).toEqual(reply)
	const small = { ...next, turn: 3, tools: request.tools }
	expect(await run(worker.native.step(small))).toEqual(reply)
	expect(engine.mock.calls).toEqual([
		[large, expect.any(AbortSignal)],
		[next, expect.any(AbortSignal), true],
		[small, expect.any(AbortSignal)],
	])
	expect(
		worker.submit.mock.calls.map(([, init]) =>
			new Headers(init?.headers).get(NATIVE_ANTIGRAVITY_LAZY_HEADER),
		),
	).toEqual(["1", null])

	const old = await listen(
		createServer((incoming, response) => {
			if (incoming.method === "GET") {
				response.end(JSON.stringify({ protocol: [1, 1], features: [] }))
				return
			}
			response.end(JSON.stringify({ ...reply, protocol: 1 }))
		}),
	)
	const oldContainer = await makeWorker(old)
	expect(await run(oldContainer.native.step(large))).toEqual(reply)
	expect(
		new Headers(oldContainer.submit.mock.calls[0]?.[1]?.headers).has(
			NATIVE_ANTIGRAVITY_LAZY_HEADER,
		),
	).toBe(false)
})

it("negotiates once and sends versioned tool steps to the new container", async () => {
	const steps = vi.fn(async (step: NativeStepRequest) => (step.results.length === 0 ? call : reply))
	const origin = await listen(createNativeStepServer(controlToken, steps))
	const { native, probe, submit } = await makeWorker(origin)
	expect(await run(native.step({ ...request, [nativeStepReceiptToken]: receiptToken }))).toEqual(
		call,
	)
	expect(await run(native.step(resume))).toEqual(reply)
	expect(probe).toHaveBeenCalledTimes(1)
	expect(new Headers(submit.mock.calls[0]?.[1]?.headers).has(NATIVE_STEP_RECEIPT_HEADER)).toBe(
		false,
	)
	expect(
		submit.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Schema.Json),
	).toEqual([
		{ ...request, protocol: 1 },
		{ ...resume, protocol: 1 },
	])
	expect(steps.mock.calls.map(([step]) => step)).toEqual([request, resume])
})

it("waits for the private receipt acknowledgement before returning the same native result", async () => {
	const arrived = Promise.withResolvers<void>()
	const acknowledge = Promise.withResolvers<void>()
	const engine = vi.fn(async () => reply)
	const complete = vi.fn(async () => {
		arrived.resolve()
		await acknowledge.promise
	})
	const origin = await listen(createNativeStepServer(controlToken, engine, complete))
	const { native, submit } = await makeWorker(origin)
	let returned = false
	const result = run(native.step({ ...request, [nativeStepReceiptToken]: receiptToken })).then(
		(value) => {
			returned = true
			return value
		},
	)
	try {
		await Promise.race([
			arrived.promise,
			result.then(() => {
				throw new Error("The step returned before recording its receipt.")
			}),
		])
		expect(returned).toBe(false)
		expect(engine).toHaveBeenCalledExactlyOnceWith(request, expect.any(AbortSignal))
		expect(complete).toHaveBeenCalledExactlyOnceWith(
			request,
			JSON.stringify({ ...reply, protocol: 1 }),
			receiptToken,
			expect.any(AbortSignal),
		)
		const step = submit.mock.calls[0]?.[1]
		expect(new Headers(step?.headers).get(NATIVE_STEP_RECEIPT_HEADER)).toBe(receiptToken)
		expect(String(step?.body)).not.toContain(receiptToken)
	} finally {
		acknowledge.resolve()
	}
	expect(await result).toEqual(reply)
	expect(submit).toHaveBeenCalledOnce()
})

it("returns a completed native result if the receipt callback is unavailable", async () => {
	const engine = vi.fn(async () => reply)
	const origin = await listen(
		createNativeStepServer(controlToken, engine, async () => {
			throw new Error("The fixture dropped the receipt callback.")
		}),
	)
	const { native, submit } = await makeWorker(origin)
	expect(await run(native.step({ ...request, [nativeStepReceiptToken]: receiptToken }))).toEqual(
		reply,
	)
	expect(engine).toHaveBeenCalledOnce()
	expect(submit).toHaveBeenCalledOnce()
})

it("probes again when the stored control token changes", async () => {
	const tokens: Array<string | undefined> = []
	const origin = await listen(
		createServer((incoming, outgoing) => {
			if (incoming.method === "GET") {
				tokens.push(incoming.headers.authorization)
				return outgoing.writeHead(404).end()
			}
			return outgoing.end(JSON.stringify(reply))
		}),
	)
	const { native, storage } = await makeWorker(origin)
	expect(await run(native.step(request))).toEqual(reply)
	storage.set("native-machine-token", "next-control-token")
	expect(await run(native.step(resume))).toEqual(reply)
	expect(tokens).toEqual([authorization, "Bearer next-control-token"])
	expect([...storage]).toEqual([["native-machine-token", "next-control-token"]])
})

it.each([
	{ status: 401, body: "" },
	{ status: 405, body: "" },
	{ status: 200, body: `{"protocol":[2,3],"features":[]}` },
	{ status: 200, body: `{"protocol":[2,1],"features":[]}` },
	{ status: 200, body: '{"protocol":1}' },
	{
		status: 200,
		body: " ".repeat(MAX_NATIVE_CAPABILITIES_BYTES) + `{"protocol":[1,1],"features":[]}`,
	},
])(
	"rejects an invalid or refused capability response before POST ($status)",
	async ({ status, body }) => {
		const origin = await listen(createServer((_, response) => response.writeHead(status).end(body)))
		const { native, submit } = await makeWorker(origin)
		expect(await run(Effect.flip(native.step(request)))).toMatchObject({
			reason: "protocol_unavailable",
		})
		expect(submit).not.toHaveBeenCalled()
	},
)

it("sends a step once when the response is lost after the engine has received it", async () => {
	const engine = vi.fn(async () => reply)
	const origin = await listen(createNativeStepServer(controlToken, engine))
	const loseResponse: typeof fetch = async (input, init) => {
		const response = await fetch(input, init)
		expect(response.status).toBe(200)
		await response.text()
		throw new Error("Simulated lost response")
	}
	const { native, probe, submit } = await makeWorker(origin, loseResponse)
	expect(await run(Effect.flip(native.step(request)))).toMatchObject({ reason: "step_refused" })
	expect(probe).toHaveBeenCalledTimes(1)
	expect(submit).toHaveBeenCalledTimes(1)
	expect(engine).toHaveBeenCalledTimes(1)
})

it("rejects missing protocol in a negotiated reply without resubmitting", async () => {
	const engine = vi.fn(async () => reply)
	const origin = await listen(createNativeStepServer(controlToken, engine))
	const stripProtocol: typeof fetch = async (input, init) => {
		const response = await fetch(input, init)
		expect(await response.json()).toEqual({ ...reply, protocol: 1 })
		return Response.json(reply)
	}
	const { native, submit } = await makeWorker(origin, stripProtocol)
	expect(await run(Effect.flip(native.step(request)))).toMatchObject({ reason: "response_invalid" })
	expect(submit).toHaveBeenCalledTimes(1)
	expect(engine).toHaveBeenCalledTimes(1)
})

it.each([
	request,
	{ ...request, harness: "claude-code", nativeSession: "00112233-4455-4677-8899-aabbccddeeff" },
	{ ...request, harness: "antigravity" },
	{ ...request, harness: "grok-build" },
] satisfies ReadonlyArray<NativeStepRequest>)(
	"sends images for $harness only to containers that advertise the image feature",
	async (base) => {
		const imageRequest = {
			...base,
			images: [{ media_type: "image/png", data: "aW1hZ2U=" }],
		} satisfies NativeStepRequest
		const engine = vi.fn(async () => reply)
		const modern = await listen(createNativeStepServer(controlToken, engine))
		expect((await post(modern, imageRequest)).status).toBe(400)
		const nextWorker = await makeWorker(modern)
		expect(await run(nextWorker.native.step(imageRequest))).toEqual(reply)
		expect(engine).toHaveBeenCalledWith(imageRequest, expect.any(AbortSignal))
		expect(nextWorker.submit).toHaveBeenCalledTimes(1)

		const bodies: Array<object> = []
		const old = await listen(
			createServer(
				(incoming, response) =>
					void (async () => {
						if (incoming.method === "GET") {
							response
								.writeHead(200, { "content-type": "application/json" })
								.end(JSON.stringify({ protocol: [1, 1], features: [NATIVE_STEP_RECEIPTS] }))
							return
						}
						incoming.setEncoding("utf8")
						let body = ""
						for await (const chunk of incoming) {
							body += chunk
						}
						bodies.push(JSON.parse(body))
						response.end(JSON.stringify({ ...reply, protocol: 1 }))
					})(),
			),
		)
		const previousWorker = await makeWorker(old)
		expect(await run(Effect.flip(previousWorker.native.step(imageRequest)))).toMatchObject({
			name: "NativeStepImagesUnsupported",
		})
		expect(previousWorker.submit).not.toHaveBeenCalled()
		expect(await run(previousWorker.native.step({ ...imageRequest, images: [] }))).toEqual(reply)
		expect(bodies).toEqual([{ ...base, protocol: 1 }])
	},
)

it("applies per-step environment additions, updates, and revocations across turns on one warm server", async () => {
	const observedEnvs: Array<Record<string, string>> = []
	const engine = vi.fn(async (step: NativeStepRequest) => {
		observedEnvs.push(forwardedHarnessEnv(step.env))
		return reply
	})
	const origin = await listen(createNativeStepServer(controlToken, engine))
	const turn1 = await post(
		origin,
		{
			...request,
			turn: 1,
			nativeTools: true,
			env: {
				VAULT_TOKEN: "placeholder-v1",
				REVOKED_KEY: "should-disappear",
				CHECKFU_NATIVE_CONTROL_TOKEN: "must-not-forward",
			},
		},
		1,
	)
	expect(turn1.status).toBe(200)
	const turn2 = await post(
		origin,
		{
			...request,
			turn: 2,
			nativeTools: true,
			env: {
				VAULT_TOKEN: "placeholder-v2",
				ADDED_KEY: "newly-added",
			},
		},
		1,
	)
	expect(turn2.status).toBe(200)
	const turn3 = await post(
		origin,
		{
			...request,
			turn: 3,
			nativeTools: true,
			env: {},
		},
		1,
	)
	expect(turn3.status).toBe(200)
	expect(observedEnvs).toEqual([
		{ VAULT_TOKEN: "placeholder-v1", REVOKED_KEY: "should-disappear" },
		{ VAULT_TOKEN: "placeholder-v2", ADDED_KEY: "newly-added" },
		{},
	])
})

it("aborts an in-flight step on POST /abort and preempts stale turns when a newer turn arrives", async () => {
	const startedTurn1 = Promise.withResolvers<void>()
	const startedTurn2 = Promise.withResolvers<void>()
	const abortedTurns: Array<number> = []
	const engine = vi.fn(async (step: NativeStepRequest, signal: AbortSignal) => {
		if (step.turn === 1) {
			startedTurn1.resolve()
			await new Promise<void>((_, reject) => {
				signal.addEventListener(
					"abort",
					() => {
						abortedTurns.push(1)
						reject(new Error("aborted"))
					},
					{ once: true },
				)
			})
		}
		if (step.turn === 2) {
			startedTurn2.resolve()
			await new Promise<void>((_, reject) => {
				signal.addEventListener(
					"abort",
					() => {
						abortedTurns.push(2)
						reject(new Error("aborted"))
					},
					{ once: true },
				)
			})
		}
		return { type: "reply" as const, text: `turn ${step.turn} completed` }
	})
	const origin = await listen(createNativeStepServer(controlToken, engine))

	// Explicit POST /abort cancels turn 1 immediately.
	const turn1Promise = post(origin, { ...request, turn: 1 }, 1)
	await startedTurn1.promise
	const unauthAbort = await fetch(`${origin}/abort`, { method: "POST" })
	expect(unauthAbort.status).toBe(401)
	const abortRes = await fetch(`${origin}/abort`, {
		method: "POST",
		headers: { authorization },
	})
	expect(abortRes.status).toBe(204)
	expect((await turn1Promise).status).toBe(500)
	expect(abortedTurns).toEqual([1])

	// A strictly newer turn preempts a lingering prior turn instead of failing with 409,
	// while a duplicate of the same turn still receives 409.
	const turn2Promise = post(origin, { ...request, turn: 2 }, 1)
	await startedTurn2.promise
	expect((await post(origin, { ...request, turn: 2 }, 1)).status).toBe(409)
	const turn3Res = await post(origin, { ...request, turn: 3 }, 1)
	expect(turn3Res.status).toBe(200)
	expect(await turn3Res.json()).toEqual({ type: "reply", text: "turn 3 completed", protocol: 1 })
	expect((await turn2Promise).status).toBe(500)
	expect(abortedTurns).toEqual([1, 2])
})

it("sends x-checkfu-native-step-id when negotiated, reattaches via GET /step/:stepId, and aborts with stepId before destroying", async () => {
	const stepId = crypto.randomUUID()
	const started = Promise.withResolvers<void>()
	const release = Promise.withResolvers<NativeStepResult>()
	const engine = vi.fn(async () => {
		started.resolve()
		return await release.promise
	})
	const origin = await listen(createNativeStepServer(controlToken, engine))

	// Simulate Worker eviction dropping the original POST /step connection after the container starts running.
	const dropFirstPost: typeof fetch = async (input, init) => {
		if (init?.method === "POST" && new URL(String(input)).pathname === "/step") {
			const responsePromise = fetch(input, init)
			await started.promise
			void responsePromise.catch(() => undefined)
			throw new Error("Simulated DO crash mid-step")
		}
		return fetch(input, init)
	}
	const worker1 = await makeWorker(origin, dropFirstPost)
	expect(
		await run(Effect.flip(worker1.native.step({ ...request, [nativeStepId]: stepId }))),
	).toMatchObject({ reason: "step_refused" })
	expect(new Headers(worker1.submit.mock.calls[0]?.[1]?.headers).get(NATIVE_STEP_ID_HEADER)).toBe(
		stepId,
	)
	expect(engine).toHaveBeenCalledTimes(1)

	// Fresh cold Worker instance reattaches over GET /step/:stepId?wait_ms=60000 and receives the single run's result.
	let pollCount = 0
	const pollFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input))
		if (init?.method === "GET" && url.pathname === `/step/${stepId}`) {
			pollCount += 1
			if (pollCount === 1) {
				// Force a short 202 cycle first to exercise the 202 -> 200 long-poll loop.
				url.searchParams.set("wait_ms", "30")
				return fetch(url, init)
			}
			release.resolve(reply)
		}
		return fetch(url, init)
	}
	const worker2 = await makeWorker(origin, pollFetch)
	expect(await run(worker2.native.reattach(stepId, request))).toEqual(reply)
	expect(pollCount).toBe(2)
	expect(engine).toHaveBeenCalledTimes(1)

	// Unknown stepId returns "missing" on 404 (with x-checkfu-native-reattach: missing).
	expect(await run(worker2.native.reattach(crypto.randomUUID(), request))).toBe("missing")
})

it("returns missing on reattach without starting a container when stopped, missing token, or legacy, and posts /abort?stepId before destroy", async () => {
	const storage = new Map<string, string>()
	let running = false
	const start = vi.fn()
	const destroy = vi.fn(async () => {
		running = false
	})
	const events: Array<string> = []
	const tcpFetch = vi.fn(async (url: string, init?: RequestInit) => {
		events.push(`${init?.method ?? "GET"} ${url}`)
		if (url.endsWith("/capabilities")) {
			return Response.json({ protocol: [1, 1], features: [NATIVE_STEP_REATTACH] })
		}
		if (url.includes("/abort")) {
			return new Response(null, { status: 204 })
		}
		return new Response(null, { status: 404, headers: { [NATIVE_REATTACH_HEADER]: "missing" } })
	})
	const container = {
		get running() {
			return running
		},
		start,
		interceptAllOutboundHttp: async () => {},
		setInactivityTimeout: async () => {},
		destroy: async () => {
			events.push("destroy")
			await destroy()
		},
		getTcpPort: () => ({ fetch: tcpFetch }),
	}
	const adapter = makeCloudflareNativeContainer({
		storage: {
			kv: {
				get: (key: string) => storage.get(key),
				put: (key: string, value: string) => storage.set(key, value),
				delete: (key: string) => storage.delete(key),
			},
		},
		container,
		egress: {},
	} as unknown as Parameters<typeof makeCloudflareNativeContainer>[0])

	// Not running -> returns "missing" immediately without starting or probing.
	expect(await adapter.reattach(crypto.randomUUID(), request)).toBe("missing")
	expect(start).not.toHaveBeenCalled()
	expect(tcpFetch).not.toHaveBeenCalled()

	// Running without retained token -> still returns "missing" without starting or destroying.
	running = true
	expect(await adapter.reattach(crypto.randomUUID(), request)).toBe("missing")
	expect(start).not.toHaveBeenCalled()
	expect(destroy).not.toHaveBeenCalled()
	expect(tcpFetch).not.toHaveBeenCalled()

	// Running with retained token -> explicit abort posts /abort?stepId=... BEFORE destroy.
	storage.set("native-machine-token", controlToken)
	const stepId = crypto.randomUUID()
	await adapter.abort(stepId)
	expect(events).toEqual([`POST http://engine/abort?stepId=${stepId}`, "destroy"])
	expect(storage.has("native-machine-token")).toBe(false)
})

it("strips readOnlyHint for older containers and collapses batched tool_calls for strict legacy Workers", async () => {
	const receivedBodies: Array<Schema.JsonObject> = []
	const oldContainer = await listen(
		createServer((incoming, outgoing) => {
			void (async () => {
				if (incoming.headers.authorization !== authorization) {
					outgoing.writeHead(401).end()
					return
				}
				if (incoming.method === "GET" && incoming.url === "/capabilities") {
					outgoing.end(JSON.stringify({ protocol: [1, 1], features: [NATIVE_STEP_RECEIPTS] }))
					return
				}
				if (incoming.method === "POST" && incoming.url === "/step") {
					incoming.setEncoding("utf8")
					let body = ""
					for await (const chunk of incoming) {
						body += chunk
					}
					receivedBodies.push(JSON.parse(body) as Schema.JsonObject)
					outgoing.end(JSON.stringify({ ...reply, protocol: 1 }))
					return
				}
				outgoing.writeHead(404).end()
			})()
		}),
	)
	const { native } = await makeWorker(oldContainer)
	const withReadOnly = {
		...request,
		tools: [{ name: "lookup", description: "Find an order.", parameters: {}, readOnlyHint: true }],
	} satisfies NativeStepRequest
	expect(await run(native.step(withReadOnly))).toEqual(reply)
	expect(receivedBodies).toHaveLength(1)
	expect(receivedBodies[0]?.["tools"]).toEqual([
		{ name: "lookup", description: "Find an order.", parameters: {} },
	])

	// Strict legacy Worker (no protocol version header) receives first tool_call from a batched pause.
	const batchedServer = await listen(
		createNativeStepServer(controlToken, async () => ({
			type: "tool_calls",
			calls: [
				{ id: "call_1", name: "lookup", arguments: { order: 1 } },
				{ id: "call_2", name: "lookup", arguments: { order: 2 } },
			],
		})),
	)
	const legacyResponse = await post(batchedServer, request)
	expect(legacyResponse.status).toBe(200)
	expect(legacyResult(await legacyResponse.text())).toEqual({
		type: "tool_call",
		id: "call_1",
		name: "lookup",
		arguments: { order: 1 },
	})
})

it("handles worker-first skew against a legacy container without step-reattach and aborts on mid-reattach cancellation", async () => {
	const stepId = crypto.randomUUID()
	// Legacy container advertises protocol [1, 1] and step-receipts, but NOT step-reattach.
	const seenRequests: Array<{
		readonly method: string
		readonly url: string
		readonly stepIdHeader: string | null
	}> = []
	const legacyOrigin = await listen(
		createServer((incoming, outgoing) => {
			if (incoming.headers.authorization !== authorization) {
				outgoing.writeHead(401).end()
				return
			}
			const url = incoming.url ?? "/"
			seenRequests.push({
				method: incoming.method ?? "GET",
				url,
				stepIdHeader:
					typeof incoming.headers[NATIVE_STEP_ID_HEADER] === "string"
						? incoming.headers[NATIVE_STEP_ID_HEADER]
						: null,
			})
			if (incoming.method === "GET" && url === "/capabilities") {
				outgoing
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ protocol: [1, 1], features: [NATIVE_STEP_RECEIPTS] }))
				return
			}
			if (incoming.method === "POST" && url === "/step") {
				incoming.resume()
				outgoing
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ ...reply, protocol: 1 }))
				return
			}
			outgoing.writeHead(404).end()
		}),
	)
	const legacyWorker = await makeWorker(legacyOrigin)
	expect(await run(legacyWorker.native.step({ ...request, [nativeStepId]: stepId }))).toEqual(reply)
	expect(await run(legacyWorker.native.reattach(stepId, request))).toBe("missing")
	expect(seenRequests).toEqual([
		{ method: "GET", url: "/capabilities", stepIdHeader: null },
		{ method: "POST", url: "/step", stepIdHeader: null },
	])

	// Mid-reattach cancellation sends POST /abort?stepId=... and destroys the container cleanly.
	const abortEvents: Array<string> = []
	const pollStarted = Promise.withResolvers<void>()
	const storage = new Map<string, string>([["native-machine-token", controlToken]])
	let running = true
	const container = {
		get running() {
			return running
		},
		start: vi.fn(),
		interceptAllOutboundHttp: async () => {},
		setInactivityTimeout: async () => {},
		destroy: async () => {
			abortEvents.push("destroy")
			running = false
		},
		getTcpPort: () => ({
			fetch: async (url: string, init?: RequestInit) => {
				const method = init?.method ?? "GET"
				abortEvents.push(`${method} ${url}`)
				if (url.endsWith("/capabilities")) {
					return Response.json({ protocol: [1, 1], features: [NATIVE_STEP_REATTACH] })
				}
				if (url.includes("/abort")) {
					return new Response(null, { status: 204 })
				}
				pollStarted.resolve()
				return await new Promise<Response>((_, reject) => {
					const sig = init?.signal as AbortSignal | undefined
					sig?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				})
			},
		}),
	}
	const adapter = makeCloudflareNativeContainer({
		storage: {
			kv: {
				get: (key: string) => storage.get(key),
				put: (key: string, value: string) => storage.set(key, value),
				delete: (key: string) => storage.delete(key),
			},
		},
		container,
		egress: {},
	} as unknown as Parameters<typeof makeCloudflareNativeContainer>[0])
	const cancelController = new AbortController()
	const reattachPromise = adapter.reattach(
		stepId,
		request,
		cancelController.signal as unknown as Parameters<typeof adapter.reattach>[2],
	)
	await pollStarted.promise
	cancelController.abort()
	await expect(reattachPromise).rejects.toThrow()
	expect(abortEvents).toEqual([
		"GET http://engine/capabilities",
		`GET http://engine/step/${stepId}?wait_ms=60000`,
		`POST http://engine/abort?stepId=${stepId}`,
		"destroy",
	])
})
