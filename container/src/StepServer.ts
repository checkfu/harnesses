import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import {
	encodeNativeStepResult,
	isNativeEngineFailure,
	isNativeStepReceiptToken,
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_FAILURE_HEADER,
	NATIVE_ANTIGRAVITY_LAZY_HEADER,
	NATIVE_ANTIGRAVITY_LAZY_TOOLS,
	NATIVE_CODEX_USER_IMAGES,
	NATIVE_MANAGED_USER_IMAGES,
	NATIVE_CLAUDE_G2,
	NATIVE_CLAUDE_USER_IMAGES,
	NATIVE_CODEX_G2,
	NATIVE_GROK_G2,
	NATIVE_ANTIGRAVITY_G2,
	NATIVE_STEP_RECEIPT_HEADER,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPTS,
	NativeEngineFailure,
	NativeStepWireRequest,
} from "../../src/Protocol/Native.ts"
import type {
	NativeCapabilities,
	NativeStepRequest,
	NativeStepResult,
} from "../../src/Protocol/Native.ts"

const RECEIPT_TIMEOUT_MS = 3_000
const ABORT_WAIT_MS = 10_000

const waitSettled = async (done: Promise<void>, timeoutMs: number): Promise<boolean> => {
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
			...(complete === undefined ? [] : [NATIVE_STEP_RECEIPTS]),
		],
	} satisfies NativeCapabilities)
	const expected = Buffer.from(`Bearer ${controlToken}`)
	const authorised = (request: IncomingMessage) => {
		const supplied = Buffer.from(request.headers.authorization ?? "")
		return supplied.length === expected.length && timingSafeEqual(expected, supplied)
	}

	let activeStep:
		| {
				readonly turn: number
				readonly stepIndex: number
				readonly abort: () => void
				readonly done: Promise<void>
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
		if (request.method === "GET" && request.url === "/capabilities") {
			response.writeHead(200, { "content-type": "application/json" }).end(capabilities)
			return
		}
		if (request.method === "POST" && request.url === "/abort") {
			request.resume()
			void (async () => {
				const current = activeStep
				if (current !== undefined) {
					current.abort()
					await waitSettled(current.done, ABORT_WAIT_MS)
				}
				if (!response.destroyed && !response.headersSent) {
					response.writeHead(204).end()
				}
			})()
			return
		}
		if (request.method !== "POST" || request.url !== "/step") {
			response.writeHead(404).end()
			return
		}
		const receipt = request.headers[NATIVE_STEP_RECEIPT_HEADER]
		if (receipt !== undefined && (!isNativeStepReceiptToken(receipt) || complete === undefined)) {
			response.writeHead(400).end()
			return
		}
		const connection = new AbortController()
		response.once("close", () => connection.abort())
		const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(600_000)])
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
			const finished = Promise.withResolvers<void>()
			const current = {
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
				const encoding = encodeNativeStepResult(result, protocol)
				if (encoding._tag === "Failure") {
					throw new NativeEngineFailure({ reason: "invalid_result" })
				}
				if (receipt !== undefined && complete !== undefined) {
					// The receipt helps recovery. A failed callback must not replace a live result.
					const receiptSignal = AbortSignal.any([signal, AbortSignal.timeout(RECEIPT_TIMEOUT_MS)])
					await complete(step, encoding.value, receipt, receiptSignal).catch(() => {
						console.warn("The native step completion receipt was not acknowledged.")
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
			const reason = isNativeEngineFailure(error)
				? error.reason
				: Schema.isSchemaError(error)
					? "invalid_step"
					: "engine_failure"
			if (!signal.aborted) {
				const message = error instanceof Error ? error.message : String(error)
				console.error(`[checkfu-native-step] reason=${reason} error=${message}`)
			}
			if (!response.destroyed && !response.headersSent) {
				response.writeHead(500, { [NATIVE_FAILURE_HEADER]: reason }).end()
			}
		})
	})
}
