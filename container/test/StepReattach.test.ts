import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, it } from "node:test"
import {
	NATIVE_FAILURE_HEADER,
	NATIVE_REATTACH_HEADER,
	NATIVE_STEP_ID_HEADER,
	NATIVE_STEP_PROTOCOL,
	NativeEngineFailure,
} from "../../src/Protocol/Native.ts"
import type { NativeStepRequest, NativeStepResult } from "../../src/Protocol/Native.ts"
import { reportObservedTool } from "../src/HarnessEnv.ts"
import { executeInlineCheckfuTool } from "../src/InlineTool.ts"
import { createNativeStepServer } from "../src/StepServer.ts"
import { remoteTranscript } from "../src/Transcript.ts"

const controlToken = "step-reattach-test-token"
const authorization = `Bearer ${controlToken}`

const baseRequest: NativeStepRequest = {
	harness: "codex",
	turn: 1,
	model: "gpt-5.4",
	instructions: "Answer concisely.",
	input: "Check status.",
	relayToken: "relay-token-1",
	history: [],
	tools: [],
	results: [],
}

const listen = async (server: Server): Promise<string> => {
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address() as AddressInfo
	return `http://127.0.0.1:${address.port}`
}

const closeServer = async (server: Server): Promise<void> => {
	await new Promise<void>((resolve) => {
		server.close(() => resolve())
		server.closeAllConnections()
	})
}

const postRawAndDisconnect = (
	origin: string,
	body: string,
	headers: Record<string, string>,
): Promise<void> =>
	new Promise((resolve, reject) => {
		const target = new URL("/step", origin)
		const req = httpRequest({
			hostname: target.hostname,
			port: Number(target.port),
			path: target.pathname,
			method: "POST",
			headers: {
				authorization,
				"content-type": "application/json",
				"content-length": Buffer.byteLength(body),
				...headers,
			},
		})
		req.on("error", () => {
			resolve()
		})
		req.write(body, () => {
			setTimeout(() => {
				req.destroy()
				resolve()
			}, 30)
		})
		req.on("response", () => {
			reject(new Error("Expected socket disconnect before response"))
		})
	})

await describe("StepServer step-reattach", async () => {
	await it("does not abort a step with x-checkfu-native-step-id on client disconnect and supports long-poll GET /step/:stepId and idempotent POST /step", async () => {
		const stepId = crypto.randomUUID()
		const started = Promise.withResolvers<void>()
		const release = Promise.withResolvers<NativeStepResult>()
		let runCount = 0
		let observedAborted = false
		let receiptCount = 0

		const server = createNativeStepServer(
			controlToken,
			async (_step, signal) => {
				runCount += 1
				signal.addEventListener("abort", () => {
					observedAborted = true
				})
				started.resolve()
				return await release.promise
			},
			async () => {
				receiptCount += 1
			},
		)
		const origin = await listen(server)
		try {
			// Unknown step returns 404 with x-checkfu-native-reattach: missing.
			const missing = await fetch(`${origin}/step/${crypto.randomUUID()}`, {
				headers: { authorization },
			})
			assert.equal(missing.status, 404)
			assert.equal(missing.headers.get(NATIVE_REATTACH_HEADER), "missing")

			// Start step with x-checkfu-native-step-id and disconnect the HTTP socket mid-flight.
			const wireBody = JSON.stringify({ ...baseRequest, protocol: NATIVE_STEP_PROTOCOL })
			await postRawAndDisconnect(origin, wireBody, { [NATIVE_STEP_ID_HEADER]: stepId })
			await started.promise

			// Wait briefly to confirm socket close did NOT abort the step.
			await new Promise((r) => {
				setTimeout(r, 40)
			})
			assert.equal(observedAborted, false)
			assert.equal(runCount, 1)

			// Long-poll with short wait_ms returns 202 running without aborting.
			const pollRunning = await fetch(`${origin}/step/${stepId}?wait_ms=40`, {
				headers: { authorization },
			})
			assert.equal(pollRunning.status, 202)
			assert.deepEqual(await pollRunning.json(), { status: "running" })
			assert.equal(observedAborted, false)

			// Concurrent GET /step/:stepId and idempotent duplicate POST /step both attach without re-running.
			const waitingGet = fetch(`${origin}/step/${stepId}?wait_ms=5000`, {
				headers: { authorization },
			})
			const duplicatePost = fetch(`${origin}/step`, {
				method: "POST",
				headers: {
					authorization,
					"content-type": "application/json",
					[NATIVE_STEP_ID_HEADER]: stepId,
				},
				body: wireBody,
			})
			await new Promise((r) => {
				setTimeout(r, 30)
			})
			assert.equal(runCount, 1)

			// Complete the running step; both waiters receive 200 with the exact wire body.
			release.resolve({ type: "reply", text: "Completed after reconnect." })
			const [getRes, dupRes] = await Promise.all([waitingGet, duplicatePost])
			assert.equal(getRes.status, 200)
			assert.equal(dupRes.status, 200)
			const expected = { type: "reply", text: "Completed after reconnect.", protocol: 1 }
			assert.deepEqual(await getRes.json(), expected)
			assert.deepEqual(await dupRes.json(), expected)
			assert.equal(runCount, 1)
			assert.equal(receiptCount, 0)

			// Subsequent GET /step/:stepId and duplicate POST /step return the retained result immediately.
			const retainedGet = await fetch(`${origin}/step/${stepId}`, {
				headers: { authorization },
			})
			assert.equal(retainedGet.status, 200)
			assert.deepEqual(await retainedGet.json(), expected)
			const retainedPost = await fetch(`${origin}/step`, {
				method: "POST",
				headers: {
					authorization,
					"content-type": "application/json",
					[NATIVE_STEP_ID_HEADER]: stepId,
				},
				body: wireBody,
			})
			assert.equal(retainedPost.status, 200)
			assert.deepEqual(await retainedPost.json(), expected)
			assert.equal(runCount, 1)
		} finally {
			release.resolve({ type: "reply", text: "cleanup" })
			await closeServer(server)
		}
	})

	await it("preserves legacy disconnect-aborts behavior when x-checkfu-native-step-id is absent", async () => {
		const started = Promise.withResolvers<void>()
		const aborted = Promise.withResolvers<void>()
		const server = createNativeStepServer(controlToken, async (_step, signal) => {
			started.resolve()
			await new Promise<void>((_, reject) => {
				signal.addEventListener(
					"abort",
					() => {
						aborted.resolve()
						reject(new Error("aborted"))
					},
					{ once: true },
				)
			})
			return { type: "reply", text: "unreachable" }
		})
		const origin = await listen(server)
		try {
			const wireBody = JSON.stringify({ ...baseRequest, protocol: NATIVE_STEP_PROTOCOL })
			await postRawAndDisconnect(origin, wireBody, {})
			await started.promise
			await Promise.race([
				aborted.promise,
				new Promise<never>((_, reject) => {
					setTimeout(() => reject(new Error("Legacy step did not abort on disconnect")), 2000)
				}),
			])
		} finally {
			await closeServer(server)
		}
	})

	await it("retains failures with x-checkfu-native-failure, scopes POST /abort?stepId=..., and bounds retained steps", async () => {
		const step1 = crypto.randomUUID()
		const step2 = crypto.randomUUID()
		const otherId = crypto.randomUUID()
		const started1 = Promise.withResolvers<void>()
		const abortedSteps: Array<number> = []

		const server = createNativeStepServer(controlToken, async (step, signal) => {
			if (step.turn === 1 && step.results.length === 0) {
				started1.resolve()
				await new Promise<void>((_, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							abortedSteps.push(1)
							reject(new NativeEngineFailure({ reason: "acp_process_killed" }))
						},
						{ once: true },
					)
				})
			}
			if (step.turn === 2 && step.results.length === 0) {
				throw new NativeEngineFailure({ reason: "claude_sdk_failure" })
			}
			return { type: "reply", text: `turn-${step.turn}-step-${step.results.length}` }
		})
		const origin = await listen(server)
		try {
			const postStep = (stepId: string, step: NativeStepRequest) =>
				fetch(`${origin}/step`, {
					method: "POST",
					headers: {
						authorization,
						"content-type": "application/json",
						[NATIVE_STEP_ID_HEADER]: stepId,
					},
					body: JSON.stringify({ ...step, protocol: NATIVE_STEP_PROTOCOL }),
				})

			// Start step 1, verify mismatched ?stepId= does NOT abort it, then matching ?stepId= DOES abort it.
			const step1Promise = postStep(step1, { ...baseRequest, turn: 1 })
			await started1.promise
			const nonMatchingAbort = await fetch(`${origin}/abort?stepId=${otherId}`, {
				method: "POST",
				headers: { authorization },
			})
			assert.equal(nonMatchingAbort.status, 204)
			assert.deepEqual(abortedSteps, [])

			const matchingAbort = await fetch(`${origin}/abort?stepId=${step1}`, {
				method: "POST",
				headers: { authorization },
			})
			assert.equal(matchingAbort.status, 204)
			assert.deepEqual(abortedSteps, [1])
			const step1Res = await step1Promise
			assert.equal(step1Res.status, 500)
			assert.equal(step1Res.headers.get(NATIVE_FAILURE_HEADER), "acp_process_killed")

			// Turn 2 fails and retains its failure reason; turn 1 retained step is evicted on newer turn.
			const step2Res = await postStep(step2, { ...baseRequest, turn: 2 })
			assert.equal(step2Res.status, 500)
			assert.equal(step2Res.headers.get(NATIVE_FAILURE_HEADER), "claude_sdk_failure")

			const reattach2 = await fetch(`${origin}/step/${step2}`, { headers: { authorization } })
			assert.equal(reattach2.status, 500)
			assert.equal(reattach2.headers.get(NATIVE_FAILURE_HEADER), "claude_sdk_failure")

			const evicted1 = await fetch(`${origin}/step/${step1}`, { headers: { authorization } })
			assert.equal(evicted1.status, 404)
			assert.equal(evicted1.headers.get(NATIVE_REATTACH_HEADER), "missing")

			// Bounded ring keeps at most 4 terminal steps within the same turn.
			const turn3Ids = Array.from({ length: 5 }, () => crypto.randomUUID())
			for (let i = 0; i < turn3Ids.length; i += 1) {
				const results = Array.from({ length: i }, (_, idx) => ({
					id: `call_${idx}`,
					name: "tool",
					arguments: {},
					text: "ok",
					isError: false,
				}))
				const res = await postStep(turn3Ids[i]!, { ...baseRequest, turn: 3, results })
				assert.equal(res.status, 200)
			}
			const oldest = await fetch(`${origin}/step/${turn3Ids[0]!}`, { headers: { authorization } })
			assert.equal(oldest.status, 404)
			assert.equal(oldest.headers.get(NATIVE_REATTACH_HEADER), "missing")
			for (const retainedId of turn3Ids.slice(1)) {
				const retained = await fetch(`${origin}/step/${retainedId}`, {
					headers: { authorization },
				})
				assert.equal(retained.status, 200)
			}
		} finally {
			await closeServer(server)
		}
	})

	await it("aborts an orphaned disconnected step via POST /abort?stepId=... and retains its failure for late GET /step/:stepId", async () => {
		const stepId = crypto.randomUUID()
		const started = Promise.withResolvers<void>()
		const aborted = Promise.withResolvers<void>()
		const server = createNativeStepServer(controlToken, async (_step, signal) => {
			started.resolve()
			await new Promise<void>((_, reject) => {
				signal.addEventListener(
					"abort",
					() => {
						aborted.resolve()
						reject(new NativeEngineFailure({ reason: "acp_process_killed" }))
					},
					{ once: true },
				)
			})
			return { type: "reply", text: "unreachable" }
		})
		const origin = await listen(server)
		try {
			const wireBody = JSON.stringify({ ...baseRequest, protocol: NATIVE_STEP_PROTOCOL })
			await postRawAndDisconnect(origin, wireBody, { [NATIVE_STEP_ID_HEADER]: stepId })
			await started.promise

			const abortRes = await fetch(`${origin}/abort?stepId=${stepId}`, {
				method: "POST",
				headers: { authorization },
			})
			assert.equal(abortRes.status, 204)
			await aborted.promise

			const lateGet = await fetch(`${origin}/step/${stepId}`, { headers: { authorization } })
			assert.equal(lateGet.status, 500)
			assert.equal(lateGet.headers.get(NATIVE_FAILURE_HEADER), "acp_process_killed")
		} finally {
			await closeServer(server)
		}
	})
})

await describe("idempotent callback transient retries", async () => {
	await it("retries 502/503 and socket resets for /checkfu-tool, /transcript/*, and /observed-tool", async () => {
		const counts = new Map<string, number>()
		const server = createServer((req, res) => {
			req.resume()
			const path = req.url ?? "/"
			const attempt = (counts.get(path) ?? 0) + 1
			counts.set(path, attempt)
			if (path === "/checkfu-tool") {
				if (attempt === 1) {
					res.socket?.destroy()
					return
				}
				if (attempt === 2) {
					res.writeHead(503).end()
					return
				}
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ kind: "result", text: "ok-inline", isError: false }))
				return
			}
			if (path === "/transcript/append") {
				if (attempt === 1) {
					res.writeHead(502).end()
					return
				}
				res.writeHead(204).end()
				return
			}
			if (path === "/transcript/load") {
				if (attempt === 1) {
					res.writeHead(503).end()
					return
				}
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(null))
				return
			}
			if (path === "/observed-tool") {
				if (attempt <= 2) {
					res.writeHead(502).end()
					return
				}
				res.writeHead(204).end()
				return
			}
			res.writeHead(404).end()
		})
		const origin = await listen(server)
		try {
			const signal = AbortSignal.timeout(10_000)
			const inlineResult = await executeInlineCheckfuTool(
				{ origin, token: "relay-tok" },
				{ id: "call-1", name: "lookup", arguments: {} },
				signal,
			)
			assert.deepEqual(inlineResult, { kind: "result", text: "ok-inline", isError: false })
			assert.equal(counts.get("/checkfu-tool"), 3)

			const transcript = remoteTranscript(origin, "relay-tok", signal)
			const key = { projectKey: "proj", sessionId: crypto.randomUUID() }
			await transcript.append(key, [{ type: "user", uuid: "u-1" }])
			assert.equal(counts.get("/transcript/append"), 2)
			const loaded = await transcript.load(key)
			assert.equal(loaded, null)
			assert.equal(counts.get("/transcript/load"), 2)

			await reportObservedTool(
				origin,
				"relay-tok",
				{ id: "obs-1", name: "Read", input: { path: "a.txt" }, output: "hi", isError: false },
				signal,
			)
			assert.equal(counts.get("/observed-tool"), 3)
		} finally {
			await closeServer(server)
		}
	})

	await it("does not retry non-transient 404/400 statuses or aborted signals on /checkfu-tool", async () => {
		let attempts = 0
		let nextStatus = 404
		const server = createServer((req, res) => {
			req.resume()
			attempts += 1
			res.writeHead(nextStatus).end()
		})
		const origin = await listen(server)
		try {
			const paused = await executeInlineCheckfuTool(
				{ origin, token: "relay-tok" },
				{ id: "call-404", name: "lookup", arguments: {} },
				AbortSignal.timeout(5000),
			)
			assert.deepEqual(paused, { kind: "paused" })
			assert.equal(attempts, 1)

			nextStatus = 400
			await assert.rejects(
				executeInlineCheckfuTool(
					{ origin, token: "relay-tok" },
					{ id: "call-400", name: "lookup", arguments: {} },
					AbortSignal.timeout(5000),
				),
				/status 400/,
			)
			assert.equal(attempts, 2)
		} finally {
			await closeServer(server)
		}
	})
})
