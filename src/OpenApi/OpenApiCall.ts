import type { OpenApiOperation } from "../Protocol/ProtocolSchemas.ts"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { MIMEType } from "node:util"
import { compilePiSchema } from "../Pi/PiSchemaFault.ts"
import type { McpCallOutcome } from "../Pi/PiMcpTypes.ts"
import { hasSingleMediaType } from "./OpenApiMedia.ts"

export const MAX_API_RESPONSE_BYTES = 1024 * 1024
export const API_CALL_TIMEOUT_MS = 60_000

export const ApiRequest = Schema.Struct({
	method: Schema.String,
	url: Schema.String,
	headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
	body: Schema.optionalKey(Schema.String),
})
export type ApiRequest = typeof ApiRequest.Type

export const ApiAnswer = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		status: Schema.Int,
		content_type: Schema.NullOr(Schema.String),
		location: Schema.NullOr(Schema.String),
		body: Schema.String,
		allow_structured: Schema.optionalKey(Schema.Literal(true)),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		message: Schema.String,
		too_large: Schema.optionalKey(Schema.Literal(true)),
	}),
])
export type ApiAnswer = typeof ApiAnswer.Type

export const uncertainApiAnswer = (method: string, message: string) => ({
	ok: false as const,
	message: /^(?:GET|HEAD|OPTIONS)$/iu.test(method)
		? message
		: `${message} The operation may have taken effect. Check its outcome before retrying.`,
})

const tooLarge = (method: string, limit: number): ApiAnswer => ({
	...uncertainApiAnswer(
		method,
		`The API answered with more than ${limit} bytes, more than a tool result can hold. Ask for less: a smaller page, a narrower filter, or fewer fields.`,
	),
	too_large: true,
})

const responseMedia = (type: string | null): MIMEType | undefined => {
	if (type === null) {
		return undefined
	}
	try {
		return new MIMEType(type)
	} catch {
		return undefined
	}
}

const textDecoderFor = (media: MIMEType | undefined): TextDecoder => {
	try {
		const textual =
			media !== undefined &&
			((media.type === "text" && media.subtype !== "json" && !media.subtype.endsWith("+json")) ||
				media.essence === "application/xml" ||
				media.subtype.endsWith("+xml"))
		return new TextDecoder(textual ? (media.params.get("charset") ?? undefined) : undefined)
	} catch {
		return new TextDecoder()
	}
}

export const openApiAnswerOf = async (
	response: Response,
	method: string,
	signal: AbortSignal,
	contentType = response.headers.get("content-type"),
	limit = MAX_API_RESPONSE_BYTES,
): Promise<ApiAnswer> => {
	const declared = Number(response.headers.get("content-length") ?? "")
	const representationLength =
		response.body === null && (method === "HEAD" || (method === "GET" && response.status === 304))
	if (!representationLength && Number.isFinite(declared) && declared > limit) {
		void response.body?.cancel().catch(() => undefined)
		return tooLarge(method, limit)
	}
	const media = responseMedia(contentType)
	const decoder = textDecoderFor(media)
	let jsonDecoder =
		contentType !== null &&
		media !== undefined &&
		(media.essence === "application/json" ||
			(media.subtype.length > 5 &&
				media.subtype.endsWith("+json") &&
				!media.essence.includes("*"))) &&
		hasSingleMediaType(contentType)
			? new TextDecoder("utf-8", { fatal: true })
			: undefined
	const checkEncoding = (chunk?: Uint8Array) => {
		try {
			jsonDecoder?.decode(chunk, { stream: chunk !== undefined })
		} catch {
			// Keep producing bounded display text after invalid UTF-8.
			jsonDecoder = undefined
		}
	}
	const reader = response.body?.getReader()
	let body = ""
	let size = 0
	if (reader !== undefined) {
		const cancel = () => {
			void reader.cancel().catch(() => undefined)
		}
		signal.addEventListener("abort", cancel, { once: true })
		try {
			signal.throwIfAborted()
			for (;;) {
				const { done, value } = await reader.read()
				signal.throwIfAborted()
				if (done) {
					break
				}
				size += value.byteLength
				if (size > limit) {
					return tooLarge(method, limit)
				}
				body += decoder.decode(value, { stream: true })
				checkEncoding(value)
			}
			body += decoder.decode()
			checkEncoding()
		} finally {
			signal.removeEventListener("abort", cancel)
			cancel()
			reader.releaseLock()
		}
	}
	signal.throwIfAborted()
	return {
		ok: true,
		status: response.status,
		content_type: response.headers.get("content-type"),
		location: response.headers.get("location"),
		body,
		...(jsonDecoder === undefined ? {} : { allow_structured: true }),
	}
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const structuredOf = (
	schema: Schema.JsonObject | undefined,
	body: string,
): Schema.Json | undefined => {
	if (schema === undefined) {
		return undefined
	}
	const parsed = parseJson(body)
	if (Option.isNone(parsed)) {
		return undefined
	}
	const validator = compilePiSchema(schema)
	if (Result.isFailure(validator)) {
		return undefined
	}
	try {
		return validator.success.check(parsed.value) ? parsed.value : undefined
	} catch {
		return undefined
	}
}

export const outcomeOf = (operation: OpenApiOperation, answer: ApiAnswer): McpCallOutcome => {
	if (!answer.ok) {
		return { ok: false, kind: "connection", message: answer.message }
	}
	const head = [
		`HTTP ${answer.status}`,
		...(answer.content_type === null ? [] : [`content-type: ${answer.content_type}`]),
		...(answer.location === null ? [] : [`location: ${answer.location}`]),
	].join("\n")
	const parsed =
		answer.allow_structured === true && answer.status >= 200 && answer.status < 300
			? structuredOf(operation.output_schema, answer.body)
			: undefined
	return {
		ok: true,
		content: [{ type: "text", text: answer.body === "" ? head : `${head}\n\n${answer.body}` }],
		...(parsed === undefined ? {} : { structuredContent: parsed }),
		isError: answer.status >= 400,
	}
}

export const requestOf = (
	request: ApiRequest,
	extra: ReadonlyArray<readonly [string, string]>,
	signal?: AbortSignal,
) =>
	new Request(request.url, {
		method: request.method,
		headers: [...request.headers, ...extra].map(([name, value]) => [name, value]),
		...(request.body === undefined ? {} : { body: request.body }),
		redirect: "manual",
		...(signal === undefined ? {} : { signal }),
	})

export const fetchAnswer = async (
	send: typeof fetch,
	request: ApiRequest,
	signal: AbortSignal,
): Promise<ApiAnswer> => {
	try {
		const response = await send(requestOf(request, [], signal))
		return await openApiAnswerOf(response, request.method, signal)
	} catch {
		return uncertainApiAnswer(request.method, "The API response could not be read.")
	}
}
