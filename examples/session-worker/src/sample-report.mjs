import { toolUseOf } from "@checkfu/harnesses/session-protocol"
import * as Effect from "effect/Effect"
import { replyOnlyPorts } from "./reply-only.mjs"

const reportPath = "/report"

export const reportWorkspace = () => ({
	...replyOnlyPorts.workspace(),
	declarations: async () => [
		{
			name: "read",
			description: "Read the sample report when the user asks for it.",
			parameters: {
				type: "object",
				properties: { path: { type: "string", enum: [reportPath] } },
				required: ["path"],
				additionalProperties: false,
			},
		},
	],
	call: async (_turn, call) => {
		const found = call.name === "read" && call.arguments.path === reportPath
		return {
			content: [{ type: "text", text: found ? "The service is healthy." : "Report not found." }],
			isError: !found,
		}
	},
})

export const answerReport = async (runtime, turn, toolUseId, allow) => {
	if (toolUseOf(toolUseId)?.turn !== turn) {
		return new Response("Approval not found.", { status: 404 })
	}
	const session = await runtime
	const result = await Effect.runPromise(
		session.answerCall(toolUseId, {
			type: "confirmation",
			allow,
			deny_message: allow ? "" : "The owner declined to read the report.",
		}),
	)
	return result === "delivered"
		? Response.json({ status: result })
		: new Response("Approval is no longer pending.", { status: 409 })
}
