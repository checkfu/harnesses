import { turnOperationId } from "@checkfu/harnesses/session-protocol"
import { makeModelUsageRecorder } from "@checkfu/harnesses/usage"

const noTools = () => {
	throw new Error("This starter only runs reply turns.")
}

export const replyOnlyPorts = {
	workspace: () => ({
		declarations: async () => [],
		enter: async () => true,
		call: noTools,
		saveToolResultFiles: noTools,
		writeScriptOutput: noTools,
	}),
	usage: makeModelUsageRecorder({
		begin: async () => ({ ok: true }),
		settle: async () => ({ ok: true }),
	}),
}

export const replyOnlyTurn = (turn, text, provider, modelId) => ({
	operationId: turnOperationId(turn),
	turn,
	provider,
	modelId,
	system: null,
	text,
	unpublishedOperationIds: [],
	repliesOnly: true,
})
