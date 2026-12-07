import type * as Cloudflare from "@alchemy.run/cloudflare"
import type { AbortSignal as WorkerdAbortSignal } from "@cloudflare/workers-types"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import type { HttpClientError } from "effect/http/HttpClientError"
import {
	MAX_NATIVE_CAPABILITIES_BYTES,
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_HARNESS_PORT,
	NATIVE_FAILURE_HEADER,
	NATIVE_STEP_RECEIPT_HEADER,
	NATIVE_STEP_RECEIPTS,
	NATIVE_STEP_PROTOCOL,
	NATIVE_CODEX_USER_IMAGES,
	NATIVE_MANAGED_USER_IMAGES,
	NativeStepImagesUnsupported,
	NativeCapabilities,
	NativeFailureReason,
	NativeStepRequest,
	NativeStepWireRequest,
	NativeStepWireResult,
	nativeStepReceiptToken,
} from "../../Protocol/Native.ts"
import type { NativeStepDispatch, NativeStepResult } from "../../Protocol/Native.ts"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { readNativeBody } from "./NativeBody.ts"

class NativeContainerUnavailable extends Data.TaggedError("NativeContainerUnavailable")<{
	readonly reason:
		| "relay_missing"
		| "request_too_large"
		| "protocol_unavailable"
		| "step_refused"
		| "response_invalid"
}> {}

const machineTokenKey = "native-machine-token"
const machineIdleMs = 30_000
const activeIdleMs = 180_000
const limit = new TextEncoder()
const encodeStep = Schema.encodeSync(Schema.fromJsonString(NativeStepRequest))
const encodeWireStep = Schema.encodeSync(Schema.fromJsonString(NativeStepWireRequest))
const decodeStep = Schema.decodeUnknownEffect(Schema.fromJsonString(NativeStepWireResult))
const decodeCapabilities = Schema.decodeUnknownOption(Schema.fromJsonString(NativeCapabilities))
const protocolUnavailable = () => new NativeContainerUnavailable({ reason: "protocol_unavailable" })

type NativeStepError =
	| NativeContainerUnavailable
	| NativeStepImagesUnsupported
	| Cloudflare.ContainerCrashedError
	| Cloudflare.ContainerError
	| Cloudflare.ContainerNotRunningError
	| Cloudflare.ContainerRateLimitedError
	| Cloudflare.EntrypointUnavailableError
	| Cloudflare.NoContainerInstanceError
	| HttpClientError

interface NativeContainer {
	readonly step: (
		request: NativeStepDispatch,
	) => Effect.Effect<NativeStepResult, NativeStepError, RuntimeContext>
}

export const makeNativeContainer = (
	state: Cloudflare.DurableObjectState["Service"],
	machine: Cloudflare.ContainerClient,
): Effect.Effect<NativeContainer, never, RuntimeContext> =>
	Effect.gen(function* () {
		const port = yield* machine.getTcpPort(NATIVE_HARNESS_PORT)
		const startup = yield* Semaphore.make(1)
		const random = yield* SecureRandom.SecureRandom
		const session = state.raw.id.name
		const storage = state.raw.storage
		let negotiated: {
			token: string
			protocol: typeof NATIVE_STEP_PROTOCOL | undefined
			features: ReadonlySet<string>
		} | undefined

		const controlToken = Effect.gen(function* () {
			const retained = storage.kv.get<string>(machineTokenKey)
			const running = yield* machine.running
			if (running && retained !== undefined) {
				return retained
			}
			if (running) {
				yield* machine.destroy()
			}
			storage.kv.delete(machineTokenKey)
			const owner = state.exports.default
			if (owner === undefined || session === undefined) {
				return yield* new NativeContainerUnavailable({ reason: "relay_missing" })
			}
			const token = yield* random.uuidV4()
			const egress = yield* owner({ props: { sandbox: session } })
			yield* machine.start({
				enableInternet: false,
				instance: "standard-1",
				env: { CHECKFU_NATIVE_CONTROL_TOKEN: token },
			})
			yield* Effect.onError(
				Effect.andThen(
					machine.interceptAllOutboundHttp(egress),
					machine.setInactivityTimeout(machineIdleMs),
				),
				() => Effect.ignore(machine.destroy()),
			)
			storage.kv.put(machineTokenKey, token)
			return token
		})

		const ready = Effect.gen(function* () {
			const token = yield* controlToken
			yield* machine.setInactivityTimeout(activeIdleMs)
			if (negotiated?.token === token) return negotiated

			// Probe the read-only route through Alchemy's port readiness and retry handling.
			const response = yield* port.fetch(
				HttpClientRequest.get("http://engine/capabilities").pipe(
					HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
				),
			)
			if (response.status === 404) {
				negotiated = { token, protocol: undefined, features: new Set() }
				return negotiated
			}
			if (response.status !== 200) return yield* protocolUnavailable()

			const web = Option.getOrUndefined(HttpClientResponse.toWeb(response))
			if (web === undefined) return yield* protocolUnavailable()
			const body = yield* Effect.tryPromise({
				try: (signal) => readNativeBody(web, signal, MAX_NATIVE_CAPABILITIES_BYTES),
				catch: protocolUnavailable,
			})
			const capabilities = Option.getOrUndefined(decodeCapabilities(body))
			if (capabilities === undefined) return yield* protocolUnavailable()
			const [minimum, maximum] = capabilities.protocol
			if (NATIVE_STEP_PROTOCOL < minimum || NATIVE_STEP_PROTOCOL > maximum) {
				return yield* protocolUnavailable()
			}
			negotiated = {
				token,
				protocol: NATIVE_STEP_PROTOCOL,
				features: new Set(capabilities.features),
			}
			return negotiated
		}).pipe(Semaphore.withPermits(startup, 1))

		const stop = Effect.sync(() => storage.kv.delete(machineTokenKey)).pipe(
			Effect.andThen(machine.destroy()),
			Semaphore.withPermits(startup, 1),
		)

		return {
			step: (request: NativeStepDispatch) =>
				Effect.gen(function* () {
					const step = { ...request }
					if ("images" in step && step.images?.length === 0) delete step.images
					const legacyBody = encodeStep(step)
					if (limit.encode(legacyBody).byteLength > MAX_NATIVE_REQUEST_BYTES) {
						return yield* new NativeContainerUnavailable({ reason: "request_too_large" })
					}
					const { token, protocol, features } = yield* ready
					const imageFeature = request.harness === "codex"
						? NATIVE_CODEX_USER_IMAGES
						: NATIVE_MANAGED_USER_IMAGES
					if ("images" in request && (request.images?.length ?? 0) > 0 && !features.has(imageFeature)) {
						return yield* Effect.fail(new NativeStepImagesUnsupported())
					}
					const receiptToken = features.has(NATIVE_STEP_RECEIPTS) ? request[nativeStepReceiptToken] : undefined
					const body = protocol === undefined ? legacyBody : encodeWireStep({ ...step, protocol })
					if (protocol !== undefined && limit.encode(body).byteLength > MAX_NATIVE_REQUEST_BYTES) {
						return yield* new NativeContainerUnavailable({ reason: "request_too_large" })
					}
					const container = state.raw.container
					if (container === undefined) {
						return yield* new NativeContainerUnavailable({ reason: "step_refused" })
					}
					// A transport error cannot establish whether the engine received this POST.
					// Alchemy retries port fetches, so submit through the native port exactly once.
					const response = yield* Effect.tryPromise({
						try: async (signal) =>
							(await container.getTcpPort(NATIVE_HARNESS_PORT).fetch("http://engine/step", {
								method: "POST",
								headers: {
									authorization: `Bearer ${token}`,
									"content-type": "application/json",
									...(receiptToken === undefined ? {} : { [NATIVE_STEP_RECEIPT_HEADER]: receiptToken }),
								},
								body,
								redirect: "manual",
								signal: signal as unknown as WorkerdAbortSignal,
							})) as unknown as Response,
						catch: () => new NativeContainerUnavailable({ reason: "step_refused" }),
					})
					if (response.status !== 200) {
						const reason = response.headers.get(NATIVE_FAILURE_HEADER)
						yield* Effect.logWarning("Native engine step refused", {
							harness: request.harness,
							step: request.results.length + 1,
							status: response.status,
							reason: Schema.is(NativeFailureReason)(reason) ? reason : "transport",
						})
						return yield* new NativeContainerUnavailable({ reason: "step_refused" })
					}
					const text = yield* Effect.tryPromise({
						try: () => response.text(),
						catch: () => new NativeContainerUnavailable({ reason: "response_invalid" }),
					})
					const { protocol: echoedProtocol, ...result } = yield* decodeStep(text).pipe(
						Effect.mapError(() => new NativeContainerUnavailable({ reason: "response_invalid" })),
					)
					if (echoedProtocol !== protocol) {
						return yield* new NativeContainerUnavailable({ reason: "response_invalid" })
					}
					return result
				}).pipe(
					Effect.ensuring(Effect.ignore(machine.setInactivityTimeout(machineIdleMs))),
					Effect.onInterrupt(() => Effect.ignore(stop)),
				),
		}
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto))
