import type * as Cloudflare from "@alchemy.run/cloudflare"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import type { HttpClientError } from "effect/http/HttpClientError"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { NATIVE_CONTROL_TOKEN_ENV, NATIVE_HARNESS_PORT } from "../../Protocol/NativeControl.ts"
import {
	NativeContainerUnavailable,
	makeNativeTransport,
	protocolUnavailable,
} from "./NativeContainerTransport.ts"
import type { NativeContainer } from "./NativeContainerTransport.ts"

type NativeStepError =
	| NativeContainerUnavailable
	| Cloudflare.ContainerCrashedError
	| Cloudflare.ContainerError
	| Cloudflare.ContainerNotRunningError
	| Cloudflare.ContainerRateLimitedError
	| Cloudflare.EntrypointUnavailableError
	| Cloudflare.NoContainerInstanceError
	| HttpClientError

export const makeNativeContainer = (
	state: Cloudflare.DurableObjectState["Service"],
	machine: Cloudflare.ContainerClient,
): Effect.Effect<NativeContainer<NativeStepError, RuntimeContext>, never, RuntimeContext> =>
	Effect.gen(function* () {
		const port = yield* machine.getTcpPort(NATIVE_HARNESS_PORT)
		return yield* makeNativeTransport<NativeStepError, RuntimeContext>({
			storage: state.raw.storage,
			container: () => state.raw.container,
			running: machine.running,
			destroy: () => machine.destroy(),
			idle: (milliseconds) => machine.setInactivityTimeout(milliseconds),
			start: (token) =>
				Effect.gen(function* () {
					const owner = state.exports.default
					const session = state.raw.id.name
					if (owner === undefined || session === undefined) {
						return yield* new NativeContainerUnavailable({ reason: "relay_missing" })
					}
					const egress = yield* owner({ props: { sandbox: session } })
					yield* machine.start({
						enableInternet: false,
						instance: "standard-1",
						env: { [NATIVE_CONTROL_TOKEN_ENV]: token },
					})
					yield* machine.interceptAllOutboundHttp(egress)
				}),
			// The Alchemy adapter already retries its read-only readiness probe.
			capabilities: (token) =>
				Effect.gen(function* () {
					const response = yield* port.fetch(
						HttpClientRequest.get("http://engine/capabilities").pipe(
							HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
						),
					)
					const web = Option.getOrUndefined(HttpClientResponse.toWeb(response))
					return web === undefined ? yield* protocolUnavailable() : web
				}),
		})
	})
