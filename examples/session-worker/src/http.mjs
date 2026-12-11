export const makeSessionEndpoint = (approve, isConfigured) => ({
	async fetch(request, env) {
		if (
			!env.SESSION_TOKEN ||
			request.headers.get("authorization") !== `Bearer ${env.SESSION_TOKEN}`
		) {
			return new Response("Unauthorized.", { status: 401 })
		}
		const route =
			/^\/sessions\/([\w-]{1,64})\/turns\/([1-9]\d{0,8})(?:\/approvals\/([\w-]{1,96}))?$/u.exec(
				new URL(request.url).pathname,
			)
		if (route === null || (route[3] !== undefined && approve === undefined)) {
			return new Response("Not found.", { status: 404 })
		}
		if (request.method !== "POST") {
			return new Response("Method not allowed.", { status: 405, headers: { allow: "POST" } })
		}
		if (isConfigured?.(env) === false) {
			return new Response("The custom harness is not configured.", { status: 503 })
		}

		let text = ""
		if (request.body !== null) {
			for await (const chunk of request.body.pipeThrough(new TextDecoderStream())) {
				text += chunk
				if (text.length > 16_000) {
					return new Response("Prompt is too long.", { status: 413 })
				}
			}
		}
		const [, name, turn, toolUseId] = route
		if (toolUseId !== undefined) {
			const answer = text.trim()
			if (answer !== "approve" && answer !== "deny") {
				return new Response("Send approve or deny.", { status: 400 })
			}
			return approve(env.SESSIONS.getByName(name), Number(turn), toolUseId, answer === "approve")
		}

		if (!text.trim()) {
			return new Response("Enter a prompt.", { status: 400 })
		}
		const outcome = await env.SESSIONS.getByName(name).reply(Number(turn), text)
		if (approve !== undefined && outcome.ok === "paused") {
			return Response.json({
				...outcome,
				calls: outcome.calls.map((call) =>
					call.awaits === "confirmation"
						? {
								...call,
								approval_path: `/sessions/${name}/turns/${turn}/approvals/${call.tool_use_id}`,
							}
						: call,
				),
			})
		}
		return Response.json(outcome)
	},
})

export default makeSessionEndpoint()
