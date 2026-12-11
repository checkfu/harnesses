import { truncateText } from "../Protocol/TextBounds.ts"
import {
	CUSTOM_HARNESS_STREAM_TYPE,
	CUSTOM_HARNESS_VERSION,
	CustomHarnessRequest,
	CustomHarnessRequestV2,
	CustomHarnessResponse,
	CustomHarnessResponseV2,
	CustomHarnessStreamFrame,
	CustomHarnessStreamFrameV2,
	discoverCustomHarnessCapabilities,
	resolveCustomHarnessCapabilities,
	MAX_CUSTOM_HARNESS_REQUEST_BYTES,
	MAX_CUSTOM_HARNESS_RESPONSE_BYTES,
	MAX_CUSTOM_HARNESS_TOOL_CALLS,
	MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH,
	MAX_CUSTOM_HARNESS_V2_REQUEST_BYTES,
} from "../Protocol/CustomHarness.ts"
import type { CustomHarnessToolResult } from "../Protocol/CustomHarness.ts"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/Limits.ts"
import { HarnessImage } from "../Protocol/ImageInput.ts"
import { customEndpointDigest } from "../Protocol/CustomEndpoint.ts"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Ndjson from "effect/encoding/Ndjson"
import type { WorkspaceToolResult } from "../Workspace/Tools.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import { hasImages } from "./ImageInput.ts"
import { interleaveToolImages } from "./HarnessTools.ts"
import type { HarnessToolImage } from "./HarnessTools.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import { nonLegacyToolResultIds } from "../LegacyDiscovery/index.ts"
import type { makeHarnessToolActions } from "./ToolActions.ts"
import { openSteppedHarness } from "./SteppedHarness.ts"
import type {
	CustomStepProtocol,
	SteppedHarnessContext,
	StepOutcome,
	StepRequest,
	ToolCall,
} from "./SteppedHarness.ts"
import { textOnlyStepHistory } from "./CustomStepHistory.ts"
import type { RuntimeResponsePreview, StartRuntimePreview } from "./TurnPreviews.ts"

export const CUSTOM_HARNESS_STEP_TIMEOUT_MS = 60_000
interface StepHttpEndpoint {
	readonly endpoint: string
	readonly token: string
	readonly protocol?: 2
	/** An opaque host-owned identifier for this endpoint's continuing history authority. */
	readonly historyScope?: string
	readonly send?: typeof fetch
	readonly startPreview?: StartRuntimePreview
	readonly stepToolImages?: ReturnType<typeof makeHarnessToolActions>["stepToolImages"]
}

const stringifyRequest = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequest))
const stringifyRequestV2 = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequestV2))
const strict = { onExcessProperty: "error" } as const
const parseResponse = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Union([CustomHarnessResponse, CustomHarnessResponseV2])),
	strict,
)
const decodeFrame = Schema.decodeUnknownEffect(
	Schema.Union([CustomHarnessStreamFrame, CustomHarnessStreamFrameV2]),
	strict,
)
const supportedImage = Schema.is(HarnessImage)
const encoder = new TextEncoder()

const invalidResponse = failedHarnessTurn(
	"custom_harness_response_invalid",
	"The custom harness response did not match the turn protocol.",
)
const unavailable = failedHarnessTurn(
	"custom_harness_unavailable",
	"The custom harness request could not be completed.",
)
const requestLimit = failedHarnessTurn(
	"custom_harness_request_limit",
	"The harness request is too large. Send fewer or smaller attachments.",
)
type StepToolContent = NonNullable<StepRequest["tool_results"][number]["content"]>

const requestBody = (request: StepRequest) =>
	stringifyRequest({ ...request, version: CUSTOM_HARNESS_VERSION })

type ResponseVersion = CustomHarnessResponse | CustomHarnessResponseV2

const outcomeOf = (response: ResponseVersion, startedAt?: number): StepOutcome => {
	switch (response.type) {
		case "tool_call":
			return {
				type: response.type,
				id: response.id,
				name: response.name,
				arguments: response.arguments,
			}
		case "error":
			return failedHarnessTurn(
				"custom_harness_turn_failed",
				"The custom harness could not complete the turn.",
			)
		case "reply": {
			const endpointReportedUsage =
				response.usage === undefined
					? undefined
					: {
							input_tokens: response.usage.input_tokens ?? 0,
							output_tokens: response.usage.output_tokens ?? 0,
							...(response.usage.cache_read_input_tokens === undefined
								? {}
								: { cache_read_input_tokens: response.usage.cache_read_input_tokens }),
							...(response.usage.cache_creation_input_tokens === undefined
								? {}
								: { cache_creation_input_tokens: response.usage.cache_creation_input_tokens }),
						}
			return {
				ok: true,
				reply: {
					...(startedAt === undefined ? {} : { response_started_at: startedAt }),
					thinking: response.version === 2 ? (response.thinking ?? null) : null,
					text: response.text,
					...(response.truncated === true ? { truncated: true as const } : {}),
					input_tokens: 0,
					output_tokens: 0,
					...response.usage,
					...(endpointReportedUsage === undefined
						? {}
						: { endpoint_reported_usage: endpointReportedUsage }),
					stop_reason: { type: response.stop_reason ?? "end_turn" },
				},
			}
		}
	}
}

const invalidBody = "invalid_body" as const
const readFailed = "read_failed" as const
type StepBody = Stream.Stream<Uint8Array, typeof invalidBody | typeof readFailed>

const readBody = (body: ReadableStream<Uint8Array>, maximum: number): StepBody =>
	Stream.fromReadableStream({
		evaluate: () => body,
		onError: () => readFailed,
		releaseLockOnEnd: true,
	}).pipe(
		Stream.mapAccumEffect(
			() => 0,
			(size, chunk) => {
				const total = size + chunk.byteLength
				return total > maximum
					? Effect.fail(invalidBody)
					: Effect.succeed([total, [chunk]] as const)
			},
		),
	)

const streamedOutcome = (
	body: StepBody,
	preview: RuntimeResponsePreview | undefined,
	version: 1 | 2,
) =>
	body.pipe(
		Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
		Stream.mapEffect((frame) => decodeFrame(frame)),
		Stream.runFoldEffect(
			(): ResponseVersion | undefined => undefined,
			(terminal, frame) => {
				if (terminal !== undefined || frame.version !== version) {
					return Effect.fail(invalidBody)
				}
				switch (frame.type) {
					case "text_delta":
						preview?.text(0, frame.text)
						return Effect.undefined
					case "thinking_start":
						preview?.thinking()
						return Effect.undefined
					default:
						return Effect.succeed(frame)
				}
			},
		),
		Effect.map((terminal) =>
			terminal === undefined
				? invalidResponse
				: outcomeOf(
						terminal,
						terminal.type === "reply" && preview?.matches(terminal.text) === true
							? preview.startedAt
							: undefined,
					),
		),
	)

const readText = (body: StepBody) =>
	Stream.runCollect(body).pipe(
		Effect.flatMap((chunks) =>
			Effect.try({
				try: () => {
					const decoder = new TextDecoder("utf-8", { fatal: true })
					const text = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("")
					return text + decoder.decode()
				},
				catch: () => invalidBody,
			}),
		),
	)

const jsonOutcome = (body: StepBody, version: 1 | 2) =>
	readText(body).pipe(
		Effect.map((text) => {
			const decoded = Option.getOrUndefined(parseResponse(text))
			return decoded?.version === version ? outcomeOf(decoded) : invalidResponse
		}),
	)

const readResponse = async (
	response: Response,
	signal: AbortSignal,
	startPreview: () => RuntimeResponsePreview | undefined,
	version: 1 | 2,
): Promise<StepOutcome> => {
	const { body } = response
	if (body === null) {
		return invalidResponse
	}
	try {
		const streamed =
			response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
			CUSTOM_HARNESS_STREAM_TYPE
		const declared = Number(response.headers.get("content-length"))
		if (!streamed && Number.isFinite(declared) && declared > MAX_CUSTOM_HARNESS_RESPONSE_BYTES) {
			return invalidResponse
		}
		const source = readBody(body, MAX_CUSTOM_HARNESS_RESPONSE_BYTES)
		const read = streamed
			? streamedOutcome(source, startPreview(), version)
			: jsonOutcome(source, version)
		return await Effect.runPromise(
			read.pipe(
				Effect.catch((error) =>
					Effect.succeed(error === readFailed ? unavailable : invalidResponse),
				),
			),
			{ signal },
		)
	} finally {
		// Response cleanup must not hold up the turn if the remote body has stopped responding.
		void body.cancel().catch(() => undefined)
	}
}

const historyScopeDigest = (options: StepHttpEndpoint) =>
	options.historyScope === undefined || options.historyScope === ""
		? undefined
		: customEndpointDigest(JSON.stringify([options.endpoint, options.historyScope]))

const discoverProtocol = async (
	options: StepHttpEndpoint,
	model: string,
	signal: AbortSignal,
): Promise<CustomStepProtocol | null> => {
	const advertised = await discoverCustomHarnessCapabilities(options, signal)
	const selected = resolveCustomHarnessCapabilities(2, advertised, model)
	if (selected.version !== 2) {
		return null
	}
	try {
		const history = selected.toolHistory ? await historyScopeDigest(options) : undefined
		return {
			version: selected.version,
			endpointDigest: await customEndpointDigest(options.endpoint),
			...(selected.images ? { images: true as const } : {}),
			...(history === undefined ? {} : { historyScopeDigest: history }),
		}
	} catch {
		return null
	}
}

const projectToolResults = (
	options: StepHttpEndpoint,
	request: StepRequest,
	turn: HarnessTurnRequest,
	protocol: CustomStepProtocol,
) => {
	const calls = nonLegacyToolResultIds(request.tools, request.tool_results)
	const projected =
		protocol.images === true && calls.length > 0 ? options.stepToolImages?.(turn, calls) : undefined
	const toolResults = request.tool_results.map((result) => {
		const images = projected?.get(result.id)
		if (images === undefined) {
			return result
		}
		const retained = images.content.filter(
			(part): part is HarnessToolImage =>
				part.type === "image" && supportedImage({ data: part.data, media_type: part.mimeType }),
		)
		const truncated =
			result.truncated === true ||
			images.truncated ||
			retained.length !== images.content.filter(({ type }) => type === "image").length
		const content =
			retained.length > 0
				? interleaveToolImages(images.content, retained, result.text.length).flatMap(
						(part): StepToolContent => {
							if (part.type === "text") {
								return [part]
							}
							// interleaveToolImages emits only images in the validated retained list.
							const image = { data: part.data, media_type: part.mimeType }
							return supportedImage(image) ? [{ type: part.type, ...image }] : []
						},
					)
				: undefined
		return {
			...result,
			...(truncated ? { truncated: true as const } : {}),
			...(content === undefined ? {} : { content }),
		}
	})
	return { ...request, tool_results: toolResults }
}

const requestBodyV2 = (
	request: StepRequest,
	turn: HarnessTurnRequest,
	protocol: CustomStepProtocol,
) =>
	stringifyRequestV2({
		...request,
		version: 2,
		...(protocol.images === true && hasImages(turn.images) ? { images: turn.images } : {}),
	})

const postStep = async (
	options: StepHttpEndpoint,
	request: StepRequest,
	signal: AbortSignal,
	turn: HarnessTurnRequest,
	protocol?: CustomStepProtocol,
): Promise<StepOutcome> => {
	const timeout = new AbortController()
	const deadline = setTimeout(() => timeout.abort(), CUSTOM_HARNESS_STEP_TIMEOUT_MS)
	const stepSignal = AbortSignal.any([signal, timeout.signal])
	try {
		stepSignal.throwIfAborted()
		const send = options.send ?? fetch
		if (protocol === undefined && hasImages(turn.images)) {
			return failedHarnessTurn(
				"custom_harness_protocol_unavailable",
				"The custom harness needs protocol version 2 to accept images.",
			)
		}
		let body =
			protocol === undefined ? requestBody(request) : requestBodyV2(request, turn, protocol)
		const maximum =
			protocol === undefined
				? MAX_CUSTOM_HARNESS_REQUEST_BYTES
				: MAX_CUSTOM_HARNESS_V2_REQUEST_BYTES
		if (encoder.encode(body).byteLength > maximum) {
			const history = textOnlyStepHistory(request.history)
			if (protocol === undefined || history === request.history) {
				return requestLimit
			}
			body = requestBodyV2({ ...request, history }, turn, protocol)
			if (encoder.encode(body).byteLength > maximum) {
				return requestLimit
			}
		}
		const response = await send(options.endpoint, {
			method: "POST",
			headers: {
				accept: `${CUSTOM_HARNESS_STREAM_TYPE}, application/json`,
				authorization: `Bearer ${options.token}`,
				"content-type": "application/json",
			},
			body,
			redirect: "manual",
			signal: stepSignal,
		})
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined)
			return unavailable
		}
		return await readResponse(
			response,
			stepSignal,
			() => options.startPreview?.(request.operation_id),
			protocol?.version ?? CUSTOM_HARNESS_VERSION,
		)
	} catch {
		if (signal.aborted) {
			return interruptedTurn
		}
		return timeout.signal.aborted
			? failedHarnessTurn("custom_harness_timeout", "The custom harness step timed out.")
			: unavailable
	} finally {
		clearTimeout(deadline)
	}
}

const toolResult = (
	call: ToolCall,
	result: WorkspaceToolResult,
	truncated?: true,
	protocol?: CustomStepProtocol,
): CustomHarnessToolResult => {
	const parts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
	const fullText = parts.join("\n")
	const text = truncateText(
		fullText,
		protocol === undefined ? MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH : MAX_TOOL_RESULT_TEXT_LENGTH,
	)
	return {
		id: call.id,
		name: call.name,
		arguments: call.arguments,
		text,
		is_error: result.isError,
		...(!truncated &&
		text === fullText &&
		(protocol?.images === true || parts.length === result.content.length)
			? {}
			: { truncated: true }),
	}
}

export const openCustomHarness = (options: SteppedHarnessContext & StepHttpEndpoint) =>
	openSteppedHarness(options, {
		kind: "custom",
		maximumCalls: MAX_CUSTOM_HARNESS_TOOL_CALLS,
		...(options.protocol === 2
			? {
					prepareProtocol: (signal: AbortSignal) =>
						discoverProtocol(options, options.first.modelId, signal),
				}
			: {}),
		refreshProtocol: async (protocol, signal) => {
			if (
				options.protocol !== 2 ||
				protocol.endpointDigest !== (await customEndpointDigest(options.endpoint))
			) {
				return null
			}
			const { historyScopeDigest: previousScope, ...withoutHistory } = protocol
			if (previousScope === undefined) {
				return protocol
			}
			if (previousScope !== (await historyScopeDigest(options))) {
				return null
			}

			const advertised = await discoverCustomHarnessCapabilities(options, signal)
			if (advertised?.versions.includes(2) !== true) {
				return null
			}
			return advertised.toolHistory === true ? protocol : withoutHistory
		},
		projectToolResults: (request, turn, protocol) =>
			projectToolResults(options, request, turn, protocol),
		fits: (request, protocol) =>
			protocol === undefined
				? encoder.encode(requestBody(request)).byteLength <= MAX_CUSTOM_HARNESS_REQUEST_BYTES
				: encoder.encode(JSON.stringify(request)).byteLength <= MAX_CUSTOM_HARNESS_V2_REQUEST_BYTES,
		exchange: (request, turn, signal, _segment, _receipt, protocol) =>
			postStep(options, request, signal, turn, protocol),
		toolResult,
	})
