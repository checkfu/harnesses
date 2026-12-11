import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import {
	encodeNativeStepResult,
	isNativeEngineFailure,
	isNativeStepId,
	isNativeStepReceiptToken,
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_FAILURE_HEADER,
	NATIVE_REATTACH_HEADER,
	NATIVE_ANTIGRAVITY_LAZY_HEADER,
	NATIVE_ANTIGRAVITY_LAZY_TOOLS,
	NATIVE_CODEX_USER_IMAGES,
	NATIVE_MANAGED_USER_IMAGES,
	NATIVE_CLAUDE_G2,
	NATIVE_CLAUDE_USER_IMAGES,
	NATIVE_CODEX_G2,
	NATIVE_GROK_G2,
	NATIVE_ANTIGRAVITY_G2,
	NATIVE_PARALLEL_TOOL_PAUSES,
	NATIVE_STEP_ID_HEADER,
	NATIVE_STEP_REATTACH,
	NATIVE_STEP_RECEIPT_HEADER,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPTS,
	NATIVE_TOOL_HISTORY,
	NativeEngineFailure,
	NativeStepWireRequest,
} from "../../src/Protocol/Native.ts"
import type {
	NativeCapabilities,
	NativeFailureReason,
	NativeStepRequest,
	NativeStepResult,
} from "../../src/Protocol/Native.ts"
import { logError, logWarning } from "./Log.ts"

const RECEIPT_TIMEOUT_MS = 5000
const ABORT_WAIT_MS = 10_000
const STEP_TIMEOUT_MS = 600_000
const MAX_REATTACH_WAIT_MS = 60_000
const MAX_RETAINED_STEPS = 4

type SettledStep =
	| { readonly status: "completed"; readonly body: string; readonly finishedAt: number }
	| {
			readonly status: "failed"
			readonly reason: NativeFailureReason
			readonly finishedAt: number
	  }

type StepEntry =
	| {
			readonly stepId: string
			readonly turn: number
			readonly stepIndex: number
			readonly status: "running"
			readonly done: Promise<SettledStep>
			readonly abort: () => void
	  }
	| ({
			readonly stepId: string
			readonly turn: number
			readonly stepIndex: number
	  } & SettledStep)

const waitSettled = async (done: Promise<unknown>, timeoutMs: number): Promise<boolean> => {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			done.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeoutMs)
			}),
		])
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer)
		}
	}
}

const failureReasonOf = (error: unknown): NativeFailureReason =>
	isNativeEngineFailure(error)
		? error.reason
		: Schema.isSchemaError(error)
			? "invalid_step"
			: "engine_failure"

const writeSettledStep = (settled: SettledStep, response: ServerResponse) => {
	if (response.destroyed || response.headersSent) {
		return
	}
	if (settled.status === "completed") {
		response.writeHead(200, { "content-type": "application/json" }).end(settled.body)
	} else {
		response.writeHead(500, { [NATIVE_FAILURE_HEADER]: settled.reason }).end()
	}
}

const serveStepEntry = (entry: StepEntry, response: ServerResponse, waitMs: number | undefined) => {
	if (response.destroyed || response.headersSent) {
		return
	}
	if (entry.status !== "running") {
		writeSettledStep(entry, response)
		return
	}
	let finished = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const cleanup = () => {
		finished = true
		if (timer !== undefined) {
			clearTimeout(timer)
			timer = undefined
		}
		response.off("close", onClose)
	}
	const onClose = () => {
		cleanup()
	}
	response.once("close", onClose)
	if (waitMs !== undefined) {
		timer = setTimeout(() => {
			if (finished) {
				return
			}
			cleanup()
			if (!response.destroyed && !response.headersSent) {
				response
					.writeHead(202, { "content-type": "application/json" })
					.end(JSON.stringify({ status: "running" }))
			}
		}, waitMs)
	}
	void entry.done.then((outcome) => {
		if (finished) {
			return
		}
		cleanup()
		writeSettledStep(outcome, response)
	})
}

const parseRequest = Schema.decodeUnknownSync(Schema.fromJsonString(NativeStepWireRequest), {
	onExcessProperty: "error",
})

const readRequest = async (request: IncomingMessage) => {
	const chunks: Array<Buffer> = []
	let length = 0
	for await (const value of request) {
		const chunk: unknown = value
		if (!Buffer.isBuffer(chunk) || length + chunk.length > MAX_NATIVE_REQUEST_BYTES) {
			throw new Error("The Checkfu engine request exceeded its limit.")
		}
		length += chunk.length
		chunks.push(chunk)
	}
	return parseRequest(Buffer.concat(chunks, length).toString("utf8"))
}

const legacyCompatibleResult = (
	result: NativeStepResult,
	protocol: typeof NATIVE_STEP_PROTOCOL | undefined,
): NativeStepResult => {
	if (protocol !== undefined || result.type !== "tool_calls") {
		return result
	}
	const [first] = result.calls
	if (first === undefined) {
		return result
	}
	return {
		type: "tool_call",
		id: first.id,
		name: first.name,
		arguments: first.arguments,
		...(result.observedTools === undefined ? {} : { observedTools: result.observedTools }),
		...(result.codexThreadId === undefined ? {} : { codexThreadId: result.codexThreadId }),
		...(result.grokSessionId === undefined ? {} : { grokSessionId: result.grokSessionId }),
		...(result.antigravityConversationId === undefined
			? {}
			: { antigravityConversationId: result.antigravityConversationId }),
	}
}

export const createNativeStepServer = (
	controlToken: string,
	runStep: (
		step: NativeStepRequest,
		signal: AbortSignal,
		lazyAntigravity?: boolean,
	) => Promise<NativeStepResult>,
	complete?: (
		step: NativeStepRequest,
		body: string,
		token: string,
		signal: AbortSignal,
	) => Promise<void>,
) => {
	const capabilities = JSON.stringify({
		protocol: [NATIVE_STEP_PROTOCOL, NATIVE_STEP_PROTOCOL],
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
			...(complete === undefined ? [] : [NATIVE_STEP_RECEIPTS]),
		],
	} satisfies NativeCapabilities)
	const expected = Buffer.from(`Bearer ${controlToken}`)
	const authorised = (request: IncomingMessage) => {
		const supplied = Buffer.from(request.headers.authorization ?? "")
		return supplied.length === expected.length && timingSafeEqual(expected, supplied)
	}

	const steps = new Map<string, StepEntry>()
	const pruneRetainedSteps = (newerTurn?: number) => {
		if (newerTurn !== undefined) {
			for (const [id, entry] of steps) {
				if (entry.status !== "running" && entry.turn < newerTurn) {
					steps.delete(id)
				}
			}
		}
		let terminalCount = 0
		for (const entry of steps.values()) {
			if (entry.status !== "running") {
				terminalCount += 1
			}
		}
		if (terminalCount <= MAX_RETAINED_STEPS) {
			return
		}
		for (const [id, entry] of steps) {
			if (terminalCount <= MAX_RETAINED_STEPS) {
				break
			}
			if (entry.status !== "running") {
				steps.delete(id)
				terminalCount -= 1
			}
		}
	}

	let activeStep:
		| {
				readonly stepId: string | undefined
				readonly turn: number
				readonly stepIndex: number
				readonly abort: () => void
				readonly done: Promise<unknown>
		  }
		| undefined
	let lastTurn = 0
	let lastStep = -1
	const isStrictlyNewer = (turn: number, stepIndex: number): boolean =>
		turn > lastTurn || (turn === lastTurn && stepIndex > lastStep)
	return createServer((request, response) => {
		if (!authorised(request)) {
			response.writeHead(401).end()
			return
		}
		let url: URL
		try {
			url = new URL(request.url ?? "/", "http://engine")
		} catch {
			response.writeHead(400).end()
			return
		}
		if (request.method === "GET" && url.pathname === "/capabilities" && url.search === "") {
			response.writeHead(200, { "content-type": "application/json" }).end(capabilities)
			return
		}
		if (request.method === "POST" && url.pathname === "/abort") {
			const targetStepId = url.searchParams.get("stepId") ?? undefined
			if (targetStepId !== undefined && !isNativeStepId(targetStepId)) {
				request.resume()
				response.writeHead(400).end()
				return
			}
			request.resume()
			void (async () => {
				const current = activeStep
				if (
					current !== undefined &&
					(targetStepId === undefined || current.stepId === targetStepId)
				) {
					current.abort()
					await waitSettled(current.done, ABORT_WAIT_MS)
				}
				if (!response.destroyed && !response.headersSent) {
					response.writeHead(204).end()
				}
			})()
			return
		}
		if (request.method === "GET" && url.pathname.startsWith("/step/")) {
			const rawSegment = url.pathname.slice("/step/".length)
			if (rawSegment.includes("/")) {
				response.writeHead(404).end()
				return
			}
			let stepId: string
			try {
				stepId = decodeURIComponent(rawSegment)
			} catch {
				response.writeHead(400).end()
				return
			}
			if (!isNativeStepId(stepId)) {
				response.writeHead(400).end()
				return
			}
			const rawWait = url.searchParams.get("wait_ms")
			let waitMs: number | undefined
			if (rawWait !== null) {
				if (!/^\d+$/u.test(rawWait)) {
					response.writeHead(400).end()
					return
				}
				waitMs = Math.min(Math.max(Number(rawWait), 1), MAX_REATTACH_WAIT_MS)
			}
			const entry = steps.get(stepId)
			if (entry === undefined) {
				response.writeHead(404, { [NATIVE_REATTACH_HEADER]: "missing" }).end()
				return
			}
			serveStepEntry(entry, response, waitMs)
			return
		}
		if (request.method !== "POST" || url.pathname !== "/step" || url.search !== "") {
			response.writeHead(404).end()
			return
		}
		const receipt = request.headers[NATIVE_STEP_RECEIPT_HEADER]
		if (receipt !== undefined && (!isNativeStepReceiptToken(receipt) || complete === undefined)) {
			request.resume()
			response.writeHead(400).end()
			return
		}
		const rawStepId = request.headers[NATIVE_STEP_ID_HEADER]
		if (rawStepId !== undefined && !isNativeStepId(rawStepId)) {
			request.resume()
			response.writeHead(400).end()
			return
		}
		const stepId = typeof rawStepId === "string" ? rawStepId : undefined
		if (stepId !== undefined) {
			const existing = steps.get(stepId)
			if (existing !== undefined) {
				request.resume()
				serveStepEntry(existing, response, undefined)
				return
			}
		}

		// Legacy POST /step (no x-checkfu-native-step-id): keep disconnect-aborts behavior unchanged.
		if (stepId === undefined) {
			const connection = new AbortController()
			response.once("close", () => connection.abort())
			const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)])
			void (async () => {
				const { protocol, ...step } = await readRequest(request)
				const hasImages = (step.images?.length ?? 0) > 0
				const lazy = request.headers[NATIVE_ANTIGRAVITY_LAZY_HEADER]
				if (
					(protocol === undefined && (receipt !== undefined || hasImages || lazy !== undefined)) ||
					(lazy !== undefined && (lazy !== "1" || step.harness !== "antigravity"))
				) {
					response.writeHead(400).end()
					return
				}
				while (activeStep !== undefined) {
					if (!isStrictlyNewer(step.turn, step.results.length)) {
						response.writeHead(409).end()
						return
					}
					const stale = activeStep
					stale.abort()
					const settled = await waitSettled(stale.done, ABORT_WAIT_MS)
					if (!settled) {
						response.writeHead(409).end()
						return
					}
					signal.throwIfAborted()
				}
				if (!isStrictlyNewer(step.turn, step.results.length)) {
					response.writeHead(409).end()
					return
				}
				lastTurn = step.turn
				lastStep = step.results.length
				pruneRetainedSteps(step.turn)
				const finished = Promise.withResolvers<void>()
				const current = {
					stepId: undefined,
					turn: step.turn,
					stepIndex: step.results.length,
					abort: () => connection.abort(),
					done: finished.promise,
				}
				activeStep = current
				try {
					const result =
						lazy === undefined ? await runStep(step, signal) : await runStep(step, signal, true)
					signal.throwIfAborted()
					const compatibleResult = legacyCompatibleResult(result, protocol)
					const encoding = encodeNativeStepResult(compatibleResult, protocol)
					if (encoding._tag === "Failure") {
						throw new NativeEngineFailure({ reason: "invalid_result" })
					}
					if (receipt !== undefined && complete !== undefined) {
						// The receipt helps recovery. A failed callback must not replace a live result.
						const receiptSignal = AbortSignal.any([signal, AbortSignal.timeout(RECEIPT_TIMEOUT_MS)])
						await complete(step, encoding.value, receipt, receiptSignal).catch(() => {
							logWarning("The native step completion receipt was not acknowledged.")
						})
					}
					signal.throwIfAborted()
					response.writeHead(200, { "content-type": "application/json" }).end(encoding.value)
				} finally {
					if (activeStep === current) {
						activeStep = undefined
					}
					finished.resolve()
				}
			})().catch((error: unknown) => {
				const reason = failureReasonOf(error)
				if (!signal.aborted) {
					logError(`[checkfu-native-step] reason=${reason}`)
				}
				if (!response.destroyed && !response.headersSent) {
					response.writeHead(500, { [NATIVE_FAILURE_HEADER]: reason }).end()
				}
			})
			return
		}

		// Reattachable POST /step: decouple execution lifecycle from this HTTP socket.
		void (async () => {
			const { protocol, ...step } = await readRequest(request)
			const racedBeforeAbort = steps.get(stepId)
			if (racedBeforeAbort !== undefined) {
				serveStepEntry(racedBeforeAbort, response, undefined)
				return
			}
			const hasImages = (step.images?.length ?? 0) > 0
			const lazy = request.headers[NATIVE_ANTIGRAVITY_LAZY_HEADER]
			if (
				(protocol === undefined && (receipt !== undefined || hasImages || lazy !== undefined)) ||
				(lazy !== undefined && (lazy !== "1" || step.harness !== "antigravity"))
			) {
				response.writeHead(400).end()
				return
			}
			while (activeStep !== undefined) {
				const raced = steps.get(stepId)
				if (raced !== undefined) {
					serveStepEntry(raced, response, undefined)
					return
				}
				if (!isStrictlyNewer(step.turn, step.results.length)) {
					response.writeHead(409).end()
					return
				}
				const stale = activeStep
				stale.abort()
				const settled = await waitSettled(stale.done, ABORT_WAIT_MS)
				if (!settled) {
					response.writeHead(409).end()
					return
				}
			}
			const racedAfterAbort = steps.get(stepId)
			if (racedAfterAbort !== undefined) {
				serveStepEntry(racedAfterAbort, response, undefined)
				return
			}
			if (!isStrictlyNewer(step.turn, step.results.length)) {
				response.writeHead(409).end()
				return
			}
			lastTurn = step.turn
			lastStep = step.results.length
			pruneRetainedSteps(step.turn)
			const stepController = new AbortController()
			const signal = AbortSignal.any([stepController.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)])
			const finished = Promise.withResolvers<SettledStep>()
			const current = {
				stepId,
				turn: step.turn,
				stepIndex: step.results.length,
				abort: () => stepController.abort(),
				done: finished.promise,
			}
			const runningEntry: StepEntry = {
				stepId,
				turn: step.turn,
				stepIndex: step.results.length,
				status: "running",
				done: finished.promise,
				abort: current.abort,
			}
			activeStep = current
			steps.set(stepId, runningEntry)
			serveStepEntry(runningEntry, response, undefined)

			void (async () => {
				let settled: SettledStep
				try {
					const result =
						lazy === undefined ? await runStep(step, signal) : await runStep(step, signal, true)
					signal.throwIfAborted()
					const compatibleResult = legacyCompatibleResult(result, protocol)
					const encoding = encodeNativeStepResult(compatibleResult, protocol)
					if (encoding._tag === "Failure") {
						throw new NativeEngineFailure({ reason: "invalid_result" })
					}
					if (receipt !== undefined && complete !== undefined) {
						// The receipt helps recovery. A failed callback must not replace a live result.
						const receiptSignal = AbortSignal.any([signal, AbortSignal.timeout(RECEIPT_TIMEOUT_MS)])
						await complete(step, encoding.value, receipt, receiptSignal).catch(() => {
							logWarning("The native step completion receipt was not acknowledged.")
						})
					}
					signal.throwIfAborted()
					settled = { status: "completed", body: encoding.value, finishedAt: Date.now() }
				} catch (error: unknown) {
					const reason = failureReasonOf(error)
					if (!signal.aborted) {
						logError(`[checkfu-native-step] reason=${reason}`)
					}
					settled = { status: "failed", reason, finishedAt: Date.now() }
				} finally {
					if (activeStep === current) {
						activeStep = undefined
					}
				}
				steps.set(stepId, {
					stepId,
					turn: step.turn,
					stepIndex: step.results.length,
					...settled,
				})
				pruneRetainedSteps()
				finished.resolve(settled)
			})()
		})().catch((error: unknown) => {
			const reason = failureReasonOf(error)
			logError(`[checkfu-native-step] reason=${reason}`)
			if (!response.destroyed && !response.headersSent) {
				response.writeHead(500, { [NATIVE_FAILURE_HEADER]: reason }).end()
			}
		})
	})
}
