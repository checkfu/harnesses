import type { Container, DurableObjectStorage } from "@cloudflare/workers-types"
import {
	MAX_NATIVE_CAPABILITIES_BYTES,
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_HARNESS_PORT,
	NATIVE_ANTIGRAVITY_LAZY_HEADER,
	NATIVE_ANTIGRAVITY_LAZY_TOOLS,
	NATIVE_FAILURE_HEADER,
	NATIVE_PARALLEL_TOOL_PAUSES,
	NATIVE_STEP_ID_HEADER,
	NATIVE_STEP_REATTACH,
	NATIVE_STEP_RECEIPT_HEADER,
	NATIVE_STEP_RECEIPTS,
	NATIVE_STEP_PROTOCOL,
	NATIVE_TOOL_HISTORY,
	NATIVE_USER_IMAGE_FEATURE,
	NativeStepImagesUnsupported,
	NativeCapabilities,
	NativeFailureReason,
	NativeStepRequest,
	NativeStepWireRequest,
	NativeStepWireResult,
	isNativeStepId,
	nativeStepId,
	nativeStepReceiptToken,
} from "../../Protocol/Native.ts"
import type { NativeStepDispatch, NativeStepResult } from "../../Protocol/Native.ts"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { readNativeBody } from "./NativeBody.ts"
import { fromWorkersResponse, toWorkersSignal } from "./WorkersBoundary.ts"
import { toolDeclarationsExceedBudget } from "../../Protocol/Limits.ts"

export class NativeContainerUnavailable extends Data.TaggedError("NativeContainerUnavailable")<{
	readonly reason:
		| "relay_missing"
		| "startup_failed"
		| "request_too_large"
		| "protocol_unavailable"
		| "step_refused"
		| "response_invalid"
}> {}

const machineTokenKey = "native-machine-token"
const machineIdleMs = 30_000
const activeIdleMs = 180_000
const reattachPollWaitMs = 60_000
const abortRequestTimeoutMs = 5000
const limit = new TextEncoder()
const encodeStep = Schema.encodeSync(Schema.fromJsonString(NativeStepRequest))
const encodeWireStep = Schema.encodeSync(Schema.fromJsonString(NativeStepWireRequest))
const decodeStep = Schema.decodeUnknownEffect(Schema.fromJsonString(NativeStepWireResult))
const decodeCapabilities = Schema.decodeUnknownOption(Schema.fromJsonString(NativeCapabilities))
export const protocolUnavailable = () =>
	new NativeContainerUnavailable({ reason: "protocol_unavailable" })

export interface NativeContainer<E, R> {
	readonly step: (
		request: NativeStepDispatch,
	) => Effect.Effect<
		NativeStepResult,
		NativeContainerUnavailable | NativeStepImagesUnsupported | E,
		R
	>
	readonly reattach: (
		stepId: string,
		request: NativeStepDispatch,
	) => Effect.Effect<NativeStepResult | "missing", NativeContainerUnavailable | E, R>
	readonly abort: (stepId?: string) => Effect.Effect<void, E, R>
}

interface NativeMachine<E, R> {
	readonly storage: Pick<DurableObjectStorage, "kv">
	readonly container: () => Container | undefined
	readonly running: Effect.Effect<boolean, E, R>
	readonly destroy: () => Effect.Effect<void, E, R>
	readonly start: (token: string) => Effect.Effect<void, NativeContainerUnavailable | E, R>
	readonly idle: (milliseconds: number) => Effect.Effect<void, E, R>
	readonly capabilities: (
		token: string,
	) => Effect.Effect<Response, NativeContainerUnavailable | E, R>
}

const decodeResponseResult = (
	response: Response,
	protocol: typeof NATIVE_STEP_PROTOCOL | undefined,
) =>
	Effect.gen(function* () {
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
	})

const stripReadOnlyHint = (step: NativeStepDispatch): NativeStepDispatch =>
	step.tools.some((tool) => tool.readOnlyHint !== undefined)
		? {
				...step,
				tools: step.tools.map(({ name, description, parameters }) => ({
					name,
					description,
					parameters,
				})),
			}
		: step

export const makeNativeTransport = <E, R>(
	machine: NativeMachine<E, R>,
): Effect.Effect<NativeContainer<E, R>> =>
	Effect.gen(function* () {
		const startup = yield* Semaphore.make(1)
		const random = yield* SecureRandom.SecureRandom
		const { storage } = machine
		let negotiated:
			| {
					token: string
					protocol: typeof NATIVE_STEP_PROTOCOL | undefined
					features: ReadonlySet<string>
			  }
			| undefined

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
			const token = yield* random.uuidV4()
			yield* Effect.onError(Effect.andThen(machine.start(token), machine.idle(machineIdleMs)), () =>
				Effect.ignore(machine.destroy()),
			)
			storage.kv.put(machineTokenKey, token)
			return token
		})

		const negotiate = (token: string) =>
			Effect.gen(function* () {
				yield* machine.idle(activeIdleMs)
				if (negotiated?.token === token) {
					return negotiated
				}
				const response = yield* machine.capabilities(token)
				if (response.status === 404) {
					negotiated = { token, protocol: undefined, features: new Set() }
					return negotiated
				}
				if (response.status !== 200) {
					return yield* protocolUnavailable()
				}

				const body = yield* Effect.tryPromise({
					try: (signal) => readNativeBody(response, signal, MAX_NATIVE_CAPABILITIES_BYTES),
					catch: protocolUnavailable,
				})
				const capabilities = Option.getOrUndefined(decodeCapabilities(body))
				if (capabilities === undefined) {
					return yield* protocolUnavailable()
				}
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
			})

		const ready = Effect.gen(function* () {
			const token = yield* controlToken
			return yield* negotiate(token)
		}).pipe(Semaphore.withPermits(startup, 1))

		const readyExisting = Effect.gen(function* () {
			const retained = storage.kv.get<string>(machineTokenKey)
			const running = yield* machine.running
			if (!running || retained === undefined) {
				return undefined
			}
			return yield* negotiate(retained)
		}).pipe(Semaphore.withPermits(startup, 1))

		const notifyAbort = (stepId?: string) =>
			Effect.gen(function* () {
				const retained = storage.kv.get<string>(machineTokenKey)
				const container = machine.container()
				if (retained === undefined || container === undefined) {
					return
				}
				const url =
					stepId === undefined || !isNativeStepId(stepId)
						? "http://engine/abort"
						: `http://engine/abort?stepId=${encodeURIComponent(stepId)}`
				yield* Effect.tryPromise({
					try: async () => {
						const res = fromWorkersResponse(
							await container.getTcpPort(NATIVE_HARNESS_PORT).fetch(url, {
								method: "POST",
								headers: { authorization: `Bearer ${retained}` },
								redirect: "manual",
								signal: toWorkersSignal(AbortSignal.timeout(abortRequestTimeoutMs)),
							}),
						)
						await res.body?.cancel().catch(() => undefined)
					},
					catch: () => undefined,
				}).pipe(Effect.ignore)
			})

		const stop = (stepId?: string) =>
			Effect.gen(function* () {
				const running = yield* machine.running
				if (running) {
					yield* Effect.ignore(notifyAbort(stepId))
				}
				negotiated = undefined
				storage.kv.delete(machineTokenKey)
				if (running) {
					yield* machine.destroy()
				}
			}).pipe(Semaphore.withPermits(startup, 1))

		return {
			step: (request: NativeStepDispatch) =>
				Effect.gen(function* () {
					const step = { ...request }
					if (step.images?.length === 0) {
						delete step.images
					}
					if (step.toolHistory?.length === 0) {
						delete step.toolHistory
					}
					const { token, protocol, features } = yield* ready
					if (!features.has(NATIVE_TOOL_HISTORY)) {
						delete step.toolHistory
					}
					const compatStep = stripReadOnlyHint(step)
					const legacyBody = encodeStep(compatStep)
					if (limit.encode(legacyBody).byteLength > MAX_NATIVE_REQUEST_BYTES) {
						return yield* new NativeContainerUnavailable({ reason: "request_too_large" })
					}
					if (step.images !== undefined && !features.has(NATIVE_USER_IMAGE_FEATURE[step.harness])) {
						return yield* Effect.fail(new NativeStepImagesUnsupported())
					}
					const receiptToken = features.has(NATIVE_STEP_RECEIPTS)
						? request[nativeStepReceiptToken]
						: undefined
					const stepId = features.has(NATIVE_STEP_REATTACH) ? request[nativeStepId] : undefined
					const lazyAntigravity =
						step.harness === "antigravity" &&
						features.has(NATIVE_ANTIGRAVITY_LAZY_TOOLS) &&
						toolDeclarationsExceedBudget(step.tools)
					const wireStep = features.has(NATIVE_PARALLEL_TOOL_PAUSES) ? step : compatStep
					const body =
						protocol === undefined ? legacyBody : encodeWireStep({ ...wireStep, protocol })
					if (protocol !== undefined && limit.encode(body).byteLength > MAX_NATIVE_REQUEST_BYTES) {
						return yield* new NativeContainerUnavailable({ reason: "request_too_large" })
					}
					const container = machine.container()
					if (container === undefined) {
						return yield* new NativeContainerUnavailable({ reason: "step_refused" })
					}
					// A transport error cannot establish whether the engine received this POST.
					// Alchemy retries port fetches, so submit through the native port exactly once.
					const response = yield* Effect.tryPromise({
						try: async (signal) =>
							fromWorkersResponse(
								await container.getTcpPort(NATIVE_HARNESS_PORT).fetch("http://engine/step", {
									method: "POST",
									headers: {
										authorization: `Bearer ${token}`,
										"content-type": "application/json",
										...(receiptToken === undefined
											? {}
											: { [NATIVE_STEP_RECEIPT_HEADER]: receiptToken }),
										...(stepId === undefined ? {} : { [NATIVE_STEP_ID_HEADER]: stepId }),
										...(lazyAntigravity ? { [NATIVE_ANTIGRAVITY_LAZY_HEADER]: "1" } : {}),
									},
									body,
									redirect: "manual",
									signal: toWorkersSignal(signal),
								}),
							),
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
					return yield* decodeResponseResult(response, protocol)
				}).pipe(
					Effect.ensuring(Effect.ignore(machine.idle(machineIdleMs))),
					Effect.onInterrupt(() => Effect.ignore(stop(request[nativeStepId]))),
				),
			reattach: (stepId: string, request: NativeStepDispatch) =>
				Effect.gen(function* () {
					if (!isNativeStepId(stepId)) {
						return "missing" as const
					}
					const existing = yield* readyExisting
					if (existing === undefined) {
						return "missing" as const
					}
					const { token, protocol, features } = existing
					if (!features.has(NATIVE_STEP_REATTACH)) {
						return "missing" as const
					}
					const container = machine.container()
					if (container === undefined) {
						return "missing" as const
					}
					const pollUrl = `http://engine/step/${encodeURIComponent(stepId)}?wait_ms=${reattachPollWaitMs}`
					return yield* Effect.gen(function* () {
						for (;;) {
							yield* Effect.ignore(machine.idle(activeIdleMs))
							const response = yield* Effect.tryPromise({
								try: async (signal) =>
									fromWorkersResponse(
										await container.getTcpPort(NATIVE_HARNESS_PORT).fetch(pollUrl, {
											method: "GET",
											headers: { authorization: `Bearer ${token}` },
											redirect: "manual",
											signal: toWorkersSignal(signal),
										}),
									),
								catch: () => new NativeContainerUnavailable({ reason: "step_refused" }),
							})
							if (response.status === 202) {
								yield* Effect.tryPromise({
									try: () => response.body?.cancel() ?? Promise.resolve(),
									catch: () => undefined,
								}).pipe(Effect.ignore)
								continue
							}
							if (response.status === 404) {
								yield* Effect.tryPromise({
									try: () => response.body?.cancel() ?? Promise.resolve(),
									catch: () => undefined,
								}).pipe(Effect.ignore)
								return "missing" as const
							}
							if (response.status !== 200) {
								const reason = response.headers.get(NATIVE_FAILURE_HEADER)
								yield* Effect.logWarning("Native engine step reattach failed", {
									harness: request.harness,
									step: request.results.length + 1,
									status: response.status,
									reason: Schema.is(NativeFailureReason)(reason) ? reason : "transport",
								})
								return yield* new NativeContainerUnavailable({ reason: "step_refused" })
							}
							return yield* decodeResponseResult(response, protocol)
						}
					}).pipe(Effect.ensuring(Effect.ignore(machine.idle(machineIdleMs))))
				}).pipe(Effect.onInterrupt(() => Effect.ignore(stop(stepId)))),
			abort: (stepId?: string) => stop(stepId),
		}
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto))
