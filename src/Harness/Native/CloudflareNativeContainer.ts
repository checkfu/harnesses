import type {
	AbortSignal as WorkerdAbortSignal,
	Container,
	ContainerStartupOptions,
	DurableObjectStorage,
	Fetcher,
} from "@cloudflare/workers-types"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { resolveHostConventions } from "../../Host/Conventions.ts"
import type { HostConventionsOverrides } from "../../Host/Conventions.ts"
import {
	NativeContainerUnavailable,
	makeNativeTransport,
	protocolUnavailable,
} from "./NativeContainerTransport.ts"
import type { NativeStepDispatch, NativeStepResult } from "../../Protocol/Native.ts"
import { fromWorkersResponse, fromWorkersSignal, toWorkersSignal } from "./WorkersBoundary.ts"

export interface CloudflareNativeContainer {
	readonly step: (
		request: NativeStepDispatch,
		signal?: WorkerdAbortSignal,
	) => Promise<NativeStepResult>
	readonly reattach: (
		stepId: string,
		request: NativeStepDispatch,
		signal?: WorkerdAbortSignal,
	) => Promise<NativeStepResult | "missing">
	readonly abort: (stepId?: string, signal?: WorkerdAbortSignal) => Promise<void>
}

const platformFailure = () => new NativeContainerUnavailable({ reason: "startup_failed" })

/** Create one adapter per Durable Object and submit one admitted step at a time. */
export const makeCloudflareNativeContainer = (options: {
	readonly storage: Pick<DurableObjectStorage, "kv">
	readonly container: Container
	readonly egress: Fetcher
	/** Select an image from container.images for durable_object scheduling. Omit for default. */
	readonly image?: string
	readonly instance?: ContainerStartupOptions["instance"]
	/** Optional host-owned naming overrides (defaults to Checkfu legacy conventions). */
	readonly conventions?: HostConventionsOverrides
}): CloudflareNativeContainer => {
	const { storage, container, egress, image, instance } = options
	const conventions = resolveHostConventions(options.conventions)
	const transport = Effect.runPromise(
		makeNativeTransport({
			storage,
			container: () => container,
			running: Effect.sync(() => container.running),
			destroy: () => Effect.tryPromise({ try: () => container.destroy(), catch: platformFailure }),
			idle: (milliseconds) =>
				Effect.tryPromise({
					try: () => container.setInactivityTimeout(milliseconds),
					catch: platformFailure,
				}),
			start: (token) =>
				Effect.tryPromise({
					try: async () => {
						container.start({
							enableInternet: false,
							env: { [conventions.controlTokenEnv]: token },
							...(image === undefined ? {} : { image }),
							...(instance === undefined ? {} : { instance }),
						})
						await container.interceptAllOutboundHttp(egress)
					},
					catch: platformFailure,
				}),
			capabilities: (token) =>
				Effect.tryPromise({
					try: async (signal) =>
						fromWorkersResponse(
							await container
								.getTcpPort(conventions.harnessPort)
								.fetch("http://engine/capabilities", {
									headers: { authorization: `Bearer ${token}` },
									redirect: "manual",
									signal: toWorkersSignal(AbortSignal.any([signal, AbortSignal.timeout(1000)])),
								}),
						),
					catch: protocolUnavailable,
				}).pipe(
					Effect.retry({ times: 99, schedule: Schedule.spaced("200 millis") }),
					Effect.timeoutOrElse({
						duration: "30 seconds",
						orElse: () => Effect.fail(protocolUnavailable()),
					}),
				),
		}),
	)
	return {
		step: async (request, signal) =>
			Effect.runPromise(
				(await transport).step(request),
				signal === undefined ? {} : { signal: fromWorkersSignal(signal) },
			),
		reattach: async (stepId, request, signal) =>
			Effect.runPromise(
				(await transport).reattach(stepId, request),
				signal === undefined ? {} : { signal: fromWorkersSignal(signal) },
			),
		abort: async (stepId, signal) =>
			Effect.runPromise(
				(await transport).abort(stepId),
				signal === undefined ? {} : { signal: fromWorkersSignal(signal) },
			),
	}
}
