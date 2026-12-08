import {
	CustomHarnessResponse,
	CustomHarnessResponseV2,
	readCustomHarnessRequest,
} from "@checkfu/harnesses/custom-harness"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/harnesses/session-protocol"
import * as Schema from "effect/Schema"

const providerUrl = "https://api.openai.com/v1/chat/completions"
const encodeStep = Schema.encodeSync(
	Schema.fromJsonString(Schema.Union([CustomHarnessResponse, CustomHarnessResponseV2])),
)
const reply = (version, value) =>
	new Response(encodeStep({ version, ...value }), {
		headers: { "content-type": "application/json" },
	})
const encoder = new TextEncoder()
const tokenLimit = 100_000_000
const imagePart = ({ media_type, data }) => ({
	type: "image_url",
	image_url: { url: `data:${media_type};base64,${data}` },
})

const boundReply = (text) => {
	const prefix = text.slice(0, MAX_MESSAGE_TEXT_LENGTH)
	const malformed = /\p{Surrogate}/u.exec(prefix)
	return malformed === null ? prefix : prefix.slice(0, malformed.index)
}

const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= tokenLimit

const terminalUsage = (usage) => {
	const prompt = usage?.prompt_tokens
	const output = usage?.completion_tokens
	const details = usage?.prompt_tokens_details
	if (
		!Number.isSafeInteger(prompt) ||
		!isTokenCount(output) ||
		(details !== undefined &&
			details !== null &&
			(typeof details !== "object" || Array.isArray(details)))
	) {
		return undefined
	}
	const cached = details?.cached_tokens ?? 0
	if (!isTokenCount(cached)) {
		return undefined
	}
	const input = prompt - cached
	if (!isTokenCount(input)) {
		return undefined
	}
	return { input_tokens: input, output_tokens: output, cache_read_input_tokens: cached }
}

const authorized = (request, token) => {
	if (!token) {
		return false
	}
	const actual = encoder.encode(request.headers.get("authorization") ?? "")
	const expected = encoder.encode(`Bearer ${token}`)
	return actual.length === expected.length && crypto.subtle.timingSafeEqual(actual, expected)
}

export default {
	async fetch(request, env) {
		if (request.method !== "POST" && request.method !== "GET") {
			return new Response(null, { status: 405 })
		}
		if (!authorized(request, env.HARNESS_TOKEN)) {
			return new Response(null, { status: 401 })
		}
		const imageModels = (env.HARNESS_IMAGE_MODELS ?? "")
			.split(",")
			.map((model) => model.trim())
			.filter((model) => model !== "" && model.length <= 256)
			.slice(0, 32)
		if (request.method === "GET") {
			return Response.json(
				{
					versions: [1, 2],
					...(imageModels.length === 0 ? {} : { image_models: imageModels }),
				},
				{ headers: { "cache-control": "no-store" } },
			)
		}
		const admitted = await readCustomHarnessRequest(request)
		if (!admitted.ok) return new Response(null, { status: admitted.status })
		const { request: step } = admitted
		if (
			step.version === 2 &&
			!imageModels.includes(step.model) &&
			((step.images?.length ?? 0) > 0 ||
				step.tool_results.some(({ content }) => content?.some(({ type }) => type === "image")))
		) {
			return new Response(null, { status: 422 })
		}
		const result = (value) => reply(step.version, value)
		const failure = () => result({ type: "error" })
		try {
			const system = [step.system, step.system_context].filter(Boolean).join("\n\n")
			const messages = [
				...(system === "" ? [] : [{ role: "system", content: system }]),
				...step.history.flatMap(({ user, assistant }) => [
					{ role: "user", content: user },
					{ role: "assistant", content: assistant },
				]),
				{
					role: "user",
					content:
						step.version === 2 && step.images?.length > 0
							? [{ type: "text", text: step.input }, ...step.images.map(imagePart)]
							: step.input,
				},
			]
			for (const result of step.tool_results) {
				messages.push(
					{
						role: "assistant",
						tool_calls: [
							{
								id: result.id,
								type: "function",
								function: { name: result.name, arguments: JSON.stringify(result.arguments) },
							},
						],
					},
					{
						role: "tool",
						tool_call_id: result.id,
						content: JSON.stringify({
							text: result.text,
							is_error: result.is_error,
							truncated: result.truncated === true,
						}),
					},
				)
				if (step.version === 2 && result.content?.some(({ type }) => type === "image")) {
					messages.push({
						role: "user",
						content: [
							{ type: "text", text: "Attachments from the preceding tool result." },
							...result.content.map((part) => (part.type === "image" ? imagePart(part) : part)),
						],
					})
				}
			}
			const tools = step.tools.map(({ name, description, parameters }) => ({
				type: "function",
				function: { name, description, parameters },
			}))
			const response = await fetch(providerUrl, {
				method: "POST",
				headers: {
					authorization: `Bearer ${env.OPENAI_API_KEY}`,
					"content-type": "application/json",
				},
				redirect: "manual",
				signal: request.signal,
				body: JSON.stringify({
					model: step.model,
					messages,
					...(tools.length === 0 ? {} : { tools, parallel_tool_calls: false }),
				}),
			})
			if (!response.ok) {
				void response.body?.cancel().catch(() => undefined)
				return failure()
			}
			const answer = await response.json()
			const choice = answer?.choices?.[0]
			const message = choice?.message
			const calls = message?.tool_calls
			if (choice?.finish_reason === "tool_calls") {
				if (!Array.isArray(calls) || calls.length !== 1) {
					return failure()
				}
				const tool = calls[0]
				if (
					tool?.type !== "function" ||
					!step.tools.some(({ name }) => name === tool.function?.name) ||
					typeof tool.function?.arguments !== "string"
				) {
					return failure()
				}
				return result({
					type: "tool_call",
					id: tool.id,
					name: tool.function.name,
					arguments: JSON.parse(tool.function.arguments),
				})
			}
			if (calls !== undefined && (!Array.isArray(calls) || calls.length > 0)) {
				return failure()
			}
			const reason = choice?.finish_reason
			const explicitRefusal =
				(reason === "stop" || reason === "length" || reason === "refusal") &&
				typeof message?.refusal === "string" &&
				message.refusal !== ""
					? message.refusal
					: undefined
			const refused =
				reason === "content_filter" || reason === "refusal" || explicitRefusal !== undefined
			const content = refused
				? (explicitRefusal ?? "The model refused to complete the request.")
				: message?.content
			if ((!refused && reason !== "stop" && reason !== "length") || typeof content !== "string") {
				return failure()
			}
			const bounded = boundReply(content)
			const usage = terminalUsage(answer?.usage)
			return result({
				type: "reply",
				text: bounded,
				...(usage === undefined ? {} : { usage }),
				...(refused ? { stop_reason: "refusal" } : {}),
				...((reason === "length" && !refused) || bounded !== content ? { truncated: true } : {}),
			})
		} catch {
			return failure()
		}
	},
}
