import type { ModelPricingSnapshot } from "../Protocol/Pricing.ts"
import type { ProviderTransport } from "./ProviderTransport.ts"
import { emptyTokenCounts } from "../Protocol/Usage.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { isModelSpendRefused } from "../Pi/ModelUsageCalls.ts"
import type { SettleUsageInput } from "../Pi/ModelUsageCalls.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import { readNativeBody } from "./Native/NativeBody.ts"
import { openCodeOperationOf } from "./OpenCodeToolPauses.ts"
import { restoreOpenCodeImageErrors } from "./OpenCodeImageResults.ts"
import {
	meteredModelStream,
	modelRequestCost,
	modelSpendRefusalResponse,
	providerModelPrice,
	rejectedCredentialResponse,
	stoppedAfterProviderRefusal,
} from "./ProviderModelUsage.ts"
import type { ProviderTokenCounts } from "./ProviderModelUsage.ts"
import { cancelledRequest } from "./ProviderUsageReceipts.ts"
import type { makeProviderUsageReceipts } from "./ProviderUsageReceipts.ts"
import type { ModelReceiptStorage } from "./ModelReceiptCheckpoint.ts"
import { TOOL_LIMIT_MESSAGE } from "./ToolLimit.ts"

const decodePayload = Schema.decodeUnknownSync(
	Schema.Struct({
		model: Schema.String,
		stream: Schema.Literal(true),
		metadata: Schema.Struct({ user_id: Schema.String }),
	}),
)

const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const terminalKey = "checkfu/opencode/provider-terminal"
export const OpenCodeProviderTerminal = Schema.Struct({
	message: Schema.String,
	ending: Schema.Union([
		Schema.Struct({ type: Schema.Literals(["normal", "output_limit", "interrupted_recovery"]) }),
		Schema.Struct({
			type: Schema.Literal("refusal"),
			text: Schema.String,
			truncated: Schema.optionalKey(Schema.Literal(true)),
		}),
	]),
})
const decodeMetadata = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Union([
			Schema.Tuple([Schema.String, Schema.Array(Schema.String)]),
			Schema.Tuple([Schema.String, Schema.Array(Schema.String), Schema.String]),
		]),
	),
)
const recoveryDispatchKey = (message: string, assistant: string) =>
	`checkfu/opencode/recovery-dispatch:${message}:${assistant}`

export const openCodeRequestUsage = (options: {
	readonly endpoint: URL
	readonly dispatch?: ProviderTransport & { readonly pricing: ModelPricingSnapshot }
	readonly session: string
	readonly receipts: ReturnType<typeof makeProviderUsageReceipts>
	readonly storage: ModelReceiptStorage
	readonly readRequest: (operation: string) => HarnessTurnRequest | undefined
	readonly ownsRequest: (operation: string, message: string) => boolean
	readonly toolLimitReached?: (operation: string) => boolean
	readonly scheduleRecovery: () => Promise<void>
	/** Optional egress-gated fetch for non-model HTTP requests (e.g. OpenCode built-in webfetch). */
	readonly egressFetch?: typeof fetch
	/** When true and no egressFetch is provided, fail closed on non-model HTTP requests (C15). */
	readonly blockDefaultEgress?: boolean
}) => {
	const session_id = options.session
	const { receipts, storage } = options
	const endingOf = (message: string) => {
		const recorded = storage.kv.get<typeof OpenCodeProviderTerminal.Type>(terminalKey)
		return recorded?.message === message ? recorded.ending : undefined
	}
	let inFlight = false
	let failedSegment:
		| { readonly message: string; readonly kind: "budget" | "accounting" | "credential" }
		| undefined
	const credentialRejectedOf = (message: string) =>
		failedSegment?.message === message && failedSegment.kind === "credential"
	const scheduleRecovery = async () => {
		try {
			await options.scheduleRecovery()
		} catch {
			Effect.runSync(Effect.logError("OpenCode could not schedule model receipt recovery."))
		}
	}
	const recover = async () => {
		try {
			await receipts.recover()
		} catch (error) {
			await scheduleRecovery()
			throw error
		}
	}
	return {
		recover,
		endingOf,
		credentialRejectedOf,
		mark: (
			request: SessionRequest,
			boundary: string | undefined,
			imageErrors: ReadonlyArray<string> | undefined,
			recovery?: string,
		) => {
			if (boundary !== undefined) {
				// Request options survive provider retries and compaction's transcript reduction.
				// The transport removes the identifier before it sends the provider request.
				request.options.metadata = {
					user_id:
						recovery !== undefined
							? JSON.stringify([boundary, imageErrors ?? [], recovery])
							: imageErrors === undefined
								? boundary
								: JSON.stringify([boundary, imageErrors]),
				}
			}
		},
		fetch: async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			if (url.origin !== options.endpoint.origin || url.pathname !== options.endpoint.pathname) {
				if (options.egressFetch !== undefined) {
					return options.egressFetch(request)
				}
				if (options.blockDefaultEgress === true) {
					return new Response("Network egress is disabled for this session.", {
						status: 403,
						headers: { "x-checkfu-egress-blocked": "true" },
					})
				}
				return fetch(request)
			}
			const { signal } = request
			const body = await readNativeBody(request, signal)
			if (request.method !== "POST" || body === null) {
				throw new Error("OpenCode sent an invalid model request.")
			}
			const payload = { ...decodeObject(body) }
			const {
				model,
				metadata: { user_id: metadata },
			} = decodePayload(payload)
			const [message, imageErrors, recovery] = metadata.startsWith("[")
				? decodeMetadata(metadata)
				: ([metadata, [], undefined] as const)
			const operation = openCodeOperationOf(message)
			const owner = operation === undefined ? undefined : options.readRequest(operation)
			if (owner === undefined || owner.modelId !== model) {
				throw new Error("OpenCode could not identify the turn issuing this model request.")
			}
			const active = () => !signal.aborted && options.ownsRequest(owner.operationId, message)
			if (!active()) {
				throw new Error("OpenCode's model request belongs to an inactive turn segment.")
			}
			if (endingOf(message)?.type === "refusal") {
				return stoppedAfterProviderRefusal()
			}
			const recoveryKey =
				recovery === undefined ? undefined : recoveryDispatchKey(message, recovery)
			if (
				endingOf(message)?.type === "interrupted_recovery" ||
				(recoveryKey !== undefined && storage.kv.get<boolean>(recoveryKey) === true)
			) {
				storage.kv.put(terminalKey, { message, ending: { type: "interrupted_recovery" } })
				await storage.sync()
				return Response.json(
					{
						type: "error",
						error: {
							type: "invalid_request_error",
							message: "The interrupted tool continuation was already dispatched.",
						},
					},
					{ status: 400 },
				)
			}
			const assertActive = () => {
				if (!active()) {
					throw new Error("OpenCode's model request lost its turn before dispatch.")
				}
				if (options.toolLimitReached?.(owner.operationId) === true) {
					throw new Error(TOOL_LIMIT_MESSAGE)
				}
			}
			const previousFailure = failedSegment?.message === message ? failedSegment.kind : undefined
			if (previousFailure === "budget") {
				return modelSpendRefusalResponse()
			}
			if (previousFailure === "credential") {
				return rejectedCredentialResponse()
			}
			if (inFlight || previousFailure !== undefined) {
				throw new Error("OpenCode could not account for another request in this turn segment.")
			}
			const dispatch = options.dispatch
			const headers = new Headers(request.headers)
			headers.delete("content-length")
			if (dispatch !== undefined) {
				headers.delete("authorization")
				headers.delete("x-api-key")
				if (owner.provider !== "anthropic") {
					headers.delete("anthropic-beta")
				}
				for (const [name, value] of new Headers(dispatch.headers)) {
					headers.set(name, value)
				}
			}
			const pricing = dispatch?.pricing ?? providerModelPrice("anthropic", model)
			const request_id = crypto.randomUUID()
			let dispatched = false
			let settlement: Promise<void> | undefined
			const receiptOf = (counts?: ProviderTokenCounts): SettleUsageInput => ({
				session_id,
				request_id,
				...(dispatched
					? {
							usage_known: counts !== undefined,
							...(counts ?? emptyTokenCounts),
							cost: modelRequestCost(pricing, counts),
						}
					: { ...cancelledRequest, close_unadmitted: true as const }),
			})
			assertActive()
			inFlight = true
			let upstreamRequest: Request
			try {
				delete payload["metadata"]
				if (imageErrors.length > 0) {
					const messages = await restoreOpenCodeImageErrors(payload["messages"], imageErrors)
					if (messages !== undefined) {
						payload["messages"] = messages
					}
					assertActive()
				}
				upstreamRequest = new Request(dispatch?.endpoint ?? request.url, {
					method: "POST",
					body: JSON.stringify({ ...payload, model: dispatch?.model ?? model }),
					headers,
					signal,
					redirect: "manual",
				})
			} catch (error) {
				inFlight = false
				throw error
			}
			try {
				await receipts.begin(
					{
						session_id,
						request_id,
						turn: owner.turn,
						provider: owner.provider,
						model,
						pricing_json: JSON.stringify(pricing),
					},
					assertActive,
				)
			} catch (error) {
				const kind = isModelSpendRefused(error) ? "budget" : "accounting"
				failedSegment = { message, kind }
				await recover().catch(() => undefined)
				inFlight = false
				if (kind === "budget") {
					return modelSpendRefusalResponse()
				}
				throw error
			}
			const settle = (counts?: ProviderTokenCounts) =>
				(settlement ??= receipts
					.settle(receiptOf(counts))
					.catch(async (error: unknown) => {
						failedSegment = { message, kind: "accounting" }
						await scheduleRecovery()
						throw error
					})
					.finally(() => {
						inFlight = false
					}))
			try {
				assertActive()
				await receipts.beforeDispatch(session_id, request_id)
				assertActive()
				if (recoveryKey !== undefined) {
					storage.kv.put(recoveryKey, true)
					await storage.sync()
					assertActive()
				}
				dispatched = true
				const upstream = await (dispatch?.fetch ?? fetch)(upstreamRequest)
				if (upstream.status === 401) {
					failedSegment = { message, kind: "credential" }
					void upstream.body?.cancel().catch(() => undefined)
					await settle()
					return rejectedCredentialResponse()
				}
				if (
					!upstream.ok ||
					upstream.body === null ||
					upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
						"text/event-stream"
				) {
					await settle()
					return upstream
				}
				return new Response(
					meteredModelStream(
						upstream.body,
						"anthropic",
						{
							active,
							signal,
							projectOutputLimit: true,
							complete: async (ending) => {
								if (ending.type !== "normal") {
									storage.kv.put(terminalKey, { message, ending })
									await storage.sync()
								} else if (endingOf(message) !== undefined) {
									storage.kv.delete(terminalKey)
									await storage.sync()
								}
							},
						},
						settle,
					),
					upstream,
				)
			} catch (error) {
				await settle()
				throw error
			}
		},
	}
}
