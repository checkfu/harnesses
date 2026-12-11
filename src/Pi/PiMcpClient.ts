import * as McpClient from "effect/ai/McpClient"
import { McpClientError, UnsupportedError } from "effect/ai/McpClientError"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpSchema from "effect/ai/McpSchema"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { MAX_MCP_RESPONSE_BYTES, McpCall, McpToolDescriptors } from "./PiMcpTypes.ts"
import { clampToolTitle } from "../Protocol/ToolEventBounds.ts"
import type {
	McpCallOutcome,
	McpCallScope,
	McpContent,
	McpExit,
	McpFailureKind,
	McpToolDescriptor,
} from "./PiMcpTypes.ts"

const MAX_STRUCTURED_CHARS = 262_144

const passesOut = (name: string): boolean => {
	const lower = name.toLowerCase()
	return lower === "accept" || lower === "content-type" || lower.startsWith("mcp-")
}

const decodeCancellation = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			...McpSchema.JsonRpcNotification.fields,
			id: Schema.optionalKey(Schema.Never),
			method: Schema.Literal(McpSchema.CancelledNotification._tag),
			params: McpSchema.CancelledNotification.payloadSchema,
		}),
	),
)

const decodeToolCall = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ method: Schema.Literal(McpSchema.CallTool._tag) })),
)

const metered = (response: Response, budget: McpCallScope["budget"]): Response => {
	if (response.body === null) {
		return response
	}
	const meter = new TransformStream<Uint8Array, Uint8Array>({
		transform: (chunk, controller) => {
			budget.bytes += chunk.byteLength
			if (budget.bytes > budget.limit) {
				budget.exceeded = true
				controller.error(new Error("The MCP server sent more than this call may read."))
				return
			}
			controller.enqueue(chunk)
		},
	})
	return new Response(response.body.pipeThrough(meter), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	})
}

class Refused extends Data.TaggedClass("McpRefused")<{ readonly kind: McpFailureKind }> {}

const isRefused = (cause: unknown): cause is Refused => Predicate.isTagged(cause, "McpRefused")

const leaving = (target: string, exit: McpExit, fetchFn: typeof fetch): HttpClient.HttpClient =>
	HttpClient.make((request, url, interrupted) =>
		Effect.gen(function* () {
			const scope = yield* McpCall
			const refuse = (description: string, kind: McpFailureKind = "connection") =>
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({
						request,
						description,
						cause: new Refused({ kind }),
					}),
				})
			if (url.href !== target) {
				return yield* refuse("This connection is for a different MCP server.")
			}
			const body =
				request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : undefined
			const cancelling =
				scope.signal?.aborted === true &&
				request.method === "POST" &&
				body !== undefined &&
				Option.isSome(decodeCancellation(body))
			const toolCall =
				request.method === "POST" && body !== undefined && Option.isSome(decodeToolCall(body))
			const call = cancelling ? { ...scope, signal: undefined } : scope
			const send = Effect.gen(function* () {
				const pass = yield* Effect.tryPromise({
					try: async () => exit(target, call),
					catch: () => refuse("The connection could not be authorized."),
				})
				if ("refused" in pass) {
					return yield* refuse(pass.refused, pass.kind)
				}
				const headers = new Headers(
					Object.entries(request.headers).filter(([name]) => passesOut(name)),
				)
				for (const [name, value] of pass.headers) {
					headers.set(name, value)
					call.sent.add(value)
				}
				for (const secret of pass.secrets) {
					call.sent.add(secret)
				}
				const response = yield* Effect.tryPromise({
					try: () => {
						call.signal?.throwIfAborted()
						if (pass.valid?.() === false) {
							throw new Error("The connection changed before this request.")
						}
						if (toolCall) {
							call.dispatch.attempted = true
						}
						return fetchFn(target, {
							method: request.method,
							headers,
							...(body === undefined ? {} : { body }),
							redirect: "manual",
							signal:
								call.signal === undefined
									? interrupted
									: AbortSignal.any([interrupted, call.signal]),
						})
					},
					catch: (cause) => refuse(`The MCP server request failed: ${String(cause)}`),
				})
				if (response.status === 401) {
					pass.rejected?.()
				}
				return { response, renewable: pass.rejected !== undefined }
			})
			const first = yield* send
			// A token can lapse in flight. Discovery is safe to resend with a renewed token; a tool call is not.
			const replays = first.response.status === 401 && first.renewable && !toolCall
			if (replays) {
				void first.response.body?.cancel().catch(() => undefined)
			}
			const { response } = replays ? yield* send : first
			return HttpClientResponse.fromWeb(request, metered(response, call.budget))
		}),
	)

const ANOTHER_PROTOCOL = new Set([400, 404, 405, 406, 415])

const speaksAnotherProtocol = (error: McpClientError): boolean => {
	const { reason } = error
	return (
		reason._tag === "ProtocolError" ||
		reason._tag === "UnsupportedError" ||
		(reason._tag === "HttpError" && ANOTHER_PROTOCOL.has(reason.status))
	)
}

const MCP_PROTOCOLS = [
	McpProtocol.v2026_07_28,
	McpProtocol.v2025_11_25,
	McpProtocol.v2025_06_18,
	McpProtocol.v2025_03_26,
] as const

const rejectsVersion = (error: McpClientError): boolean => {
	const { reason } = error
	return (
		reason._tag === "UnsupportedError" ||
		((reason._tag === "ProtocolError" || reason._tag === "HttpError") &&
			reason.code === McpSchema.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE)
	)
}

const noSharedVersion = (error: McpClientError): McpClientError =>
	rejectsVersion(error)
		? new McpClientError({
				reason: new UnsupportedError({
					description: `The MCP server speaks none of the protocol versions Checkfu supports (${MCP_PROTOCOLS.map(({ protocolVersion }) => protocolVersion).join(", ")}). It said: "${error.reason.message}"`,
				}),
			})
		: error

export const connectMcp = (
	url: string,
	exit: McpExit,
	fetchFn: typeof fetch = fetch,
): Effect.Effect<McpClient.McpClient, McpClientError, Scope.Scope> => {
	const target = new URL(url).href
	const speaking = (protocol: (typeof MCP_PROTOCOLS)[number]) =>
		McpClient.make({ name: "checkfu", version: "1" }).pipe(
			Effect.provideServiceEffect(
				McpClient.Transport,
				McpClient.http({ url: target, protocol, maxMessageBytes: MAX_MCP_RESPONSE_BYTES }),
			),
			Effect.provideService(HttpClient.HttpClient, leaving(target, exit, fetchFn)),
		)
	const [first, ...rest] = MCP_PROTOCOLS
	return rest
		.reduce(
			(attempt, protocol) =>
				attempt.pipe(Effect.catchIf(speaksAnotherProtocol, () => speaking(protocol))),
			speaking(first),
		)
		.pipe(Effect.mapError(noSharedVersion))
}

const decodeTools = Schema.decodeUnknownOption(McpToolDescriptors)
const MCP_TOOL_HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint"] as const

export const listMcpTools = (
	client: Pick<McpClient.McpClient, "listTools">,
): Effect.Effect<Option.Option<ReadonlyArray<McpToolDescriptor>>, McpClientError> =>
	Effect.map(client.listTools(), (tools) =>
		decodeTools(
			tools.map((tool) => {
				const title = tool.title ?? tool.annotations?.title
				const hints = Object.fromEntries(
					MCP_TOOL_HINTS.flatMap((hint) => {
						const value: unknown = tool.annotations?.[hint]
						return typeof value === "boolean" ? [[hint, value]] : []
					}),
				)
				return {
					name: tool.name,
					...(title === undefined ? {} : { title: clampToolTitle(title) }),
					description: tool.description ?? "",
					inputSchema: tool.inputSchema,
					...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
					...(Object.keys(hints).length === 0 ? {} : { annotations: hints }),
				}
			}),
		),
	)

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

const content = (block: McpSchema.ContentBlock): McpContent => {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text }
		case "image": {
			const mimeType = block.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? ""
			return INLINE_IMAGE_TYPES.has(mimeType)
				? { type: "image", data: Base64.encode(block.data), mimeType }
				: {
						type: "text",
						text: `[${block.mimeType} image left out: only PNG, JPEG, GIF and WebP images can be shown to the model.]`,
					}
		}
		case "resource":
			return "text" in block.resource
				? { type: "text", text: block.resource.text }
				: { type: "text", text: `[${block.resource.mimeType ?? "binary"} resource]` }
		case "resource_link":
			return {
				type: "text",
				text: JSON.stringify({
					type: block.type,
					name: block.name,
					uri: block.uri,
					mimeType: block.mimeType,
				}),
			}
		default:
			return { type: "text", text: `[${block.type}]` }
	}
}

const asTool = Schema.decodeUnknownOption(McpSchema.Tool)
const isJson = Schema.is(Schema.Json)

export const callMcpTool = (
	client: McpClient.McpClient,
	descriptor: McpToolDescriptor,
	args: Schema.JsonObject,
): Effect.Effect<McpCallOutcome, McpClientError> =>
	Option.match(asTool(descriptor), {
		onNone: () =>
			Effect.succeed({
				ok: false as const,
				kind: "connection" as const,
				message: "The MCP tool's stored description is unreadable.",
			}),
		onSome: (tool) =>
			Effect.map(client.callTool({ tool, arguments: args }), (result) => {
				const blocks = result.content.map(content)
				const structured = isJson(result.structuredContent) ? result.structuredContent : undefined
				const size = structured === undefined ? 0 : JSON.stringify(structured).length
				if (size > MAX_STRUCTURED_CHARS) {
					return {
						ok: true as const,
						content: [
							{
								type: "text" as const,
								text: `The tool ran, but its structured result of ${size} characters was left out: a tool result carries at most ${MAX_STRUCTURED_CHARS}.`,
							},
							...blocks,
						],
						isError: true,
					}
				}
				return {
					ok: true as const,
					content: blocks,
					...(structured === undefined ? {} : { structuredContent: structured }),
					isError: result.isError === true,
				}
			}),
	})

const refusalOf = (error: McpClientError): HttpClientError.HttpClientError | undefined => {
	const cause = error.reason._tag === "TransportError" ? error.reason.cause : undefined
	return HttpClientError.isHttpClientError(cause) ? cause : undefined
}

export const mcpFailureKind = (error: McpClientError): McpFailureKind => {
	const { reason } = error
	if (reason._tag === "HttpError") {
		return reason.status === 401 ? "authentication" : "connection"
	}
	const refused = refusalOf(error)?.reason.cause
	return isRefused(refused) ? refused.kind : "connection"
}

export const describeMcpFailure = (error: McpClientError, credentialed: boolean): string => {
	const { reason } = error
	if (reason._tag === "HttpError" && reason.status === 401) {
		return "The MCP server did not accept the credential (401). Check the connection before trying again."
	}
	if (reason._tag === "HttpError" && reason.status === 403) {
		return credentialed
			? "The MCP server refused the request (403). Check the connected account's permissions before trying again."
			: "The MCP server refused the request (403)."
	}
	if (reason._tag === "HttpError" && reason.status === 429) {
		return reason.retryAfter === undefined
			? "The MCP server is limiting requests (429). Try again later."
			: `The MCP server is limiting requests (429). Try again after ${reason.retryAfter}.`
	}
	if (reason._tag === "UnsupportedError") {
		return reason.description
	}
	const refused = refusalOf(error)
	return refused?.reason.description !== undefined
		? refused.reason.description
		: `The MCP server request failed: ${reason.message}`
}

export const mcpClientEnded = (error: McpClientError): boolean =>
	error.reason._tag === "ClosedError"
