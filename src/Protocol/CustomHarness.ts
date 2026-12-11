import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import * as Struct from "effect/Struct"
import { HarnessImage, HarnessImages } from "./ImageInput.ts"
import { readBoundedBody } from "./BoundedBody.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_RESULT_TEXT_LENGTH } from "./Limits.ts"
import { AgentEffort } from "./ModelEffort.ts"

export const CUSTOM_HARNESS_VERSION = 1
export const CUSTOM_HARNESS_FEATURES_HEADER = "custom-harness-features"
export const CUSTOM_HARNESS_TOOL_HISTORY = "tool-history"
const Identity = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
export const CustomHarnessCapabilities = Schema.Struct({
	versions: Schema.Array(Schema.Literals([1, 2])).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(2),
	),
	image_models: Schema.optionalKey(Schema.Array(Identity).check(Schema.isMaxLength(32))),
})
export type CustomHarnessCapabilities = typeof CustomHarnessCapabilities.Type

/** Report the configured protocol and model support. An unadvertised v2 is unavailable. */
export const resolveCustomHarnessCapabilities = (
	configuredVersion: 1 | 2,
	advertised: (CustomHarnessCapabilities & { readonly toolHistory?: boolean }) | null,
	model: string,
) => {
	if (configuredVersion === CUSTOM_HARNESS_VERSION) {
		return {
			version: CUSTOM_HARNESS_VERSION,
			reasoningText: false,
			images: false,
			toolHistory: false,
		} as const
	}
	if (advertised?.versions.includes(2) === true) {
		return {
			version: 2,
			reasoningText: true,
			images: advertised.image_models?.includes(model) === true,
			toolHistory: advertised.toolHistory === true,
		} as const
	}
	return { version: null, reasoningText: false, images: false, toolHistory: false } as const
}

const decodeCapabilities = Schema.decodeUnknownOption(
	Schema.fromJsonString(CustomHarnessCapabilities),
	{ onExcessProperty: "error" },
)

/** Read the endpoint's capability advertisement without dispatching a turn. */
export const discoverCustomHarnessCapabilities = async (
	options: {
		readonly endpoint: string
		readonly token: string
		readonly send?: typeof fetch
	},
	signal: AbortSignal,
): Promise<(CustomHarnessCapabilities & { readonly toolHistory?: true }) | null> => {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
	const send = options.send ?? fetch
	try {
		const response = await send(options.endpoint, {
			method: "GET",
			headers: { accept: "application/json", authorization: `Bearer ${options.token}` },
			redirect: "manual",
			signal: deadline,
		})
		const { body } = response
		if (body === null) {
			return null
		}
		try {
			if (!response.ok) {
				return null
			}
			const value = await readBoundedBody(response, deadline, 16 * 1024)
			const advertised = value === null ? null : Option.getOrNull(decodeCapabilities(value.text))
			const features = response.headers.get(CUSTOM_HARNESS_FEATURES_HEADER)
			return advertised !== null &&
				features?.split(",").some((feature) => feature.trim() === CUSTOM_HARNESS_TOOL_HISTORY)
				? { ...advertised, toolHistory: true }
				: advertised
		} finally {
			void body.cancel().catch(() => undefined)
		}
	} catch {
		return null
	}
}

// Version 1 endpoints and hosts both use this wire limit.
export const MAX_CUSTOM_HARNESS_TOOL_CALLS = 64
export const MAX_CUSTOM_HARNESS_TOOL_ARGUMENT_LENGTH = 16_384
export const MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH = 8192
export const MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES = 16
export const MAX_CUSTOM_HARNESS_REQUEST_BYTES = 1024 * 1024
export const MAX_CUSTOM_HARNESS_V2_REQUEST_BYTES = 2 * 1024 * 1024
export const MAX_CUSTOM_HARNESS_RESPONSE_BYTES = 128 * 1024

const Version1 = Schema.Literal(CUSTOM_HARNESS_VERSION)
const Version2 = Schema.Literal(2)
const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))
const Message = Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH))

const ToolArguments = Schema.JsonObject.check(
	Schema.makeFilter((input) =>
		JSON.stringify(input).length <= MAX_CUSTOM_HARNESS_TOOL_ARGUMENT_LENGTH
			? undefined
			: "Tool arguments exceed the custom harness limit.",
	),
)

const toolResultFields = {
	id: Name,
	name: Name,
	arguments: ToolArguments,
}
export const CustomHarnessToolResult = Schema.Struct({
	...toolResultFields,
	text: Schema.String.check(Schema.isMaxLength(MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH)),
	is_error: Schema.Boolean,
	truncated: Schema.optionalKey(Schema.Literal(true)),
})
export type CustomHarnessToolResult = typeof CustomHarnessToolResult.Type

const contentPart = Schema.Union([
	Schema.Struct({ type: Schema.Literal("text"), text: Message }),
	Schema.Struct({ type: Schema.Literal("image"), ...HarnessImage.fields }),
])

const historyExchange = Schema.Struct({ user: Message, assistant: Message })

const requestFields = {
	session_id: Identity,
	operation_id: Identity,
	step: Schema.Int.check(
		Schema.isGreaterThanOrEqualTo(1),
		Schema.isLessThanOrEqualTo(MAX_CUSTOM_HARNESS_TOOL_CALLS + 1),
	),
	model: Identity,
	effort: Schema.optionalKey(AgentEffort),
	system: Schema.NullOr(Schema.String),
	system_context: Schema.optionalKey(Schema.String),
	input: Schema.String,
	history: Schema.Array(historyExchange).check(
		Schema.isMaxLength(MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES),
	),
	tools: Schema.Array(
		Schema.Struct({ name: Name, description: Schema.String, parameters: Schema.JsonObject }),
	),
}
export const CustomHarnessRequest = Schema.Struct({
	version: Version1,
	...requestFields,
	tool_results: Schema.Array(CustomHarnessToolResult).check(
		Schema.isMaxLength(MAX_CUSTOM_HARNESS_TOOL_CALLS),
	),
})
export type CustomHarnessRequest = typeof CustomHarnessRequest.Type

export const CustomHarnessToolResultV2 = Schema.Struct({
	...toolResultFields,
	text: Schema.String.check(Schema.isMaxLength(MAX_TOOL_RESULT_TEXT_LENGTH)),
	is_error: Schema.Boolean,
	truncated: Schema.optionalKey(Schema.Literal(true)),
	content: Schema.optionalKey(Schema.Array(contentPart)),
})

export const HistoricalCustomToolResults = Schema.Array(
	CustomHarnessToolResultV2.mapFields(Struct.omit(["content"])),
).check(Schema.isMaxLength(MAX_CUSTOM_HARNESS_TOOL_CALLS))

const historyWithTools = historyExchange.mapFields((fields) => ({
	...fields,
	tool_results: Schema.optionalKey(HistoricalCustomToolResults),
}))

export const CustomHarnessRequestV2 = Schema.Struct({
	version: Version2,
	...requestFields,
	history: Schema.Array(historyWithTools).check(
		Schema.isMaxLength(MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES),
	),
	images: Schema.optionalKey(HarnessImages),
	tool_results: Schema.Array(CustomHarnessToolResultV2).check(
		Schema.isMaxLength(MAX_CUSTOM_HARNESS_TOOL_CALLS),
	),
})
export type CustomHarnessRequestV2 = typeof CustomHarnessRequestV2.Type

const decodeRequest = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Union([CustomHarnessRequest, CustomHarnessRequestV2])),
	{ onExcessProperty: "error" },
)

/** Read a versioned POST after the endpoint authenticates the caller. */
export const readCustomHarnessRequest = async (request: Request) => {
	try {
		const value = await readBoundedBody(
			request,
			request.signal,
			MAX_CUSTOM_HARNESS_V2_REQUEST_BYTES,
		)
		if (value === null) {
			return { ok: false, status: 413 } as const
		}
		const decoded = decodeRequest(value.text)
		return decoded.version === 1 && value.bytes > MAX_CUSTOM_HARNESS_REQUEST_BYTES
			? ({ ok: false, status: 413 } as const)
			: ({ ok: true, request: decoded } as const)
	} catch {
		return { ok: false, status: 400 } as const
	}
}

const TokenCount = Schema.optionalKey(
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000_000)),
)

export const CustomHarnessUsage = Schema.Struct({
	input_tokens: TokenCount,
	output_tokens: TokenCount,
	cache_read_input_tokens: TokenCount,
	cache_creation_input_tokens: TokenCount,
})
export type CustomHarnessUsage = typeof CustomHarnessUsage.Type

const replyFields = {
	type: Schema.Literal("reply"),
	text: Message,
	truncated: Schema.optionalKey(Schema.Literal(true)),
	stop_reason: Schema.optionalKey(Schema.Literals(["end_turn", "refusal"])),
	usage: Schema.optionalKey(CustomHarnessUsage),
}
const toolCallFields = {
	type: Schema.Literal("tool_call"),
	id: Name,
	name: Name,
	arguments: ToolArguments,
}
const errorType = Schema.Literal("error")
export const CustomHarnessResponse = Schema.Union([
	Schema.Struct({ version: Version1, ...replyFields }),
	Schema.Struct({ version: Version1, ...toolCallFields }),
	Schema.Struct({ version: Version1, type: errorType }),
])
export type CustomHarnessResponse = typeof CustomHarnessResponse.Type

export const CustomHarnessResponseV2 = Schema.Union([
	Schema.Struct({
		version: Version2,
		...replyFields,
		thinking: Schema.optionalKey(Message),
	}),
	Schema.Struct({ version: Version2, ...toolCallFields }),
	Schema.Struct({ version: Version2, type: errorType }),
])
export type CustomHarnessResponseV2 = typeof CustomHarnessResponseV2.Type

export const CUSTOM_HARNESS_STREAM_TYPE = "application/x-ndjson"
export const CustomHarnessStreamFrame = Schema.Union([
	Schema.Struct({ version: Version1, type: Schema.Literal("text_delta"), text: Message }),
	Schema.Struct({ version: Version1, type: Schema.Literal("thinking_start") }),
	...CustomHarnessResponse.members,
])
export type CustomHarnessStreamFrame = typeof CustomHarnessStreamFrame.Type

export const CustomHarnessStreamFrameV2 = Schema.Union([
	Schema.Struct({ version: Version2, type: Schema.Literal("text_delta"), text: Message }),
	Schema.Struct({ version: Version2, type: Schema.Literal("thinking_start") }),
	...CustomHarnessResponseV2.members,
])
