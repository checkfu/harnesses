/** @typedef {{ id: string, name: string, input: object }} ToolCall */

/**
 * @param {Request} request
 * @param {string | ((payload: unknown) => string | ToolCall | ReadonlyArray<ToolCall>)} answer
 */
export const modelResponse = async (request, answer) => {
	if (new URL(request.url).pathname !== "/v1/messages" || request.method !== "POST") {
		return new Response(null, { status: 401 })
	}
	const payload = await request.json()
	if (
		typeof payload !== "object" ||
		payload === null ||
		!("model" in payload) ||
		typeof payload.model !== "string"
	) {
		return new Response("Missing model.", { status: 400 })
	}
	const result = typeof answer === "string" ? answer : answer(payload)
	const text = typeof result === "string"
	const blocks = text
		? [{ content: { type: "text", text: "" }, delta: { type: "text_delta", text: result } }]
		: [result].flat().map(({ id, name, input }) => ({
				content: { type: "tool_use", id, name, input: {} },
				delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
			}))
	const frames = [
		{
			type: "message_start",
			message: {
				id: "msg_standalone",
				type: "message",
				role: "assistant",
				model: payload.model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 19, output_tokens: 0 },
			},
		},
		...blocks.flatMap(({ content, delta }, index) => [
			{ type: "content_block_start", index, content_block: content },
			{ type: "content_block_delta", index, delta },
			{ type: "content_block_stop", index },
		]),
		{
			type: "message_delta",
			delta: { stop_reason: text ? "end_turn" : "tool_use", stop_sequence: null },
			usage: { output_tokens: 7 },
		},
		{ type: "message_stop" },
	]
	return new Response(
		frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	)
}

export const piPausePrompt = "Read the host note and wait for the weather."
