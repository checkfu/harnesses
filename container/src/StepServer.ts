import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import {
	encodeNativeStepResult,
	isNativeEngineFailure,
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_FAILURE_HEADER,
	NATIVE_STEP_PROTOCOL,
	NativeEngineFailure,
	NativeStepWireRequest,
} from "../../src/Protocol/Native.ts"
import type { NativeCapabilities, NativeStepRequest, NativeStepResult } from "../../src/Protocol/Native.ts"

const capabilities = JSON.stringify({
	protocol: [NATIVE_STEP_PROTOCOL, NATIVE_STEP_PROTOCOL],
	features: [],
} satisfies NativeCapabilities)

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
	runStep: (step: NativeStepRequest, signal: AbortSignal) => Promise<NativeStepResult>,
) => {
	const expected = Buffer.from(`Bearer ${controlToken}`)
	const authorised = (request: IncomingMessage) => {
		const supplied = Buffer.from(request.headers.authorization ?? "")
		return supplied.length === expected.length && timingSafeEqual(expected, supplied)
	}

	let active = false
	let lastTurn = 0
	let lastStep = -1
	return createServer((request, response) => {
		if (!authorised(request)) {
			response.writeHead(401).end()
			return
		}
		if (request.method === "GET" && request.url === "/capabilities") {
			response.writeHead(200, { "content-type": "application/json" }).end(capabilities)
			return
		}
		if (request.method !== "POST" || request.url !== "/step") {
			response.writeHead(404).end()
			return
		}
		if (active) {
			response.writeHead(409).end()
			return
		}
		active = true
		const connection = new AbortController()
		response.once("close", () => connection.abort())
		const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(120_000)])
		void (async () => {
			const { protocol, ...step } = await readRequest(request)
			if (step.turn < lastTurn || (step.turn === lastTurn && step.results.length <= lastStep)) {
				response.writeHead(409).end()
				return
			}
			lastTurn = step.turn
			lastStep = step.results.length
			const result = await runStep(step, signal)
			signal.throwIfAborted()
			const encoding = encodeNativeStepResult(result, protocol)
			if (encoding._tag === "Failure") {
				throw new NativeEngineFailure({ reason: "invalid_result" })
			}
			response.writeHead(200, { "content-type": "application/json" }).end(encoding.value)
		})()
			.catch((error: unknown) => {
				if (!response.destroyed && !response.headersSent) {
					const reason = isNativeEngineFailure(error)
						? error.reason
						: Schema.isSchemaError(error)
							? "invalid_step"
							: "engine_failure"
					response.writeHead(500, { [NATIVE_FAILURE_HEADER]: reason }).end()
				}
			})
			.finally(() => {
				active = false
			})
	})
}
