import assert from "node:assert/strict"
import { nativeFixtureRequest, nativeReceiptCases } from "./native-step-receipt.mjs"

export async function verifyNativeStepReceipts({ dispatch, send, restart }) {
	for (const mode of nativeReceiptCases) {
		const path = "/" + mode
		const rollback = mode === "native-tool-rollback"
		const toolMode = mode === "native-tool" || rollback
		if (mode === "native-legacy") {
			await restart("previous")
		}
		const request = toolMode
			? {
					...nativeFixtureRequest,
					builtins: { tools: { read: { policy: "always_ask" }, write: { enabled: false } } },
				}
			: nativeFixtureRequest
		const crashed = await dispatch(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(request),
		})
		assert.equal(crashed.status, 500, await crashed.text())
		await restart()
		const recovery = await send(path + "/recover", {
			operationId: nativeFixtureRequest.operationId,
		})
		assert.deepEqual(
			await send(path + "/recover", { operationId: nativeFixtureRequest.operationId }),
			recovery,
		)
		assert.equal(await send(path + "/model-admissions", {}), 1)
		assert.deepEqual(await send(path + "/native-fixture", {}), {
			calls: 1,
			dispatches: 1,
			...(mode === "native-receipt" ? { outputTokenLimit: 16_384 } : {}),
			callbacks: mode === "native-receipt" || toolMode ? [404, 404, 204, 204] : [],
		})
		const { admission, settlement } = await send(path + "/receipt", {})
		assert.equal(settlement.request_id, admission.request_id)
		assert.equal(settlement.input_tokens, 19)
		assert.equal(settlement.output_tokens, 7)
		if (toolMode) {
			assert.equal(recovery.ok, "paused", JSON.stringify(recovery))
			assert.equal(recovery.calls.length, 1)
			const [call] = recovery.calls
			assert.equal(call.name, "read")
			assert.equal(call.awaits, "confirmation")
			assert.deepEqual(call.input, { path: "/report" })
			assert.equal(await send(path + "/workspace-count", {}), 0)
			const resume = { operationId: request.operationId, segment: 2 }
			await send(path + "/pause", { ...resume, segment: 1, pause: call.tool_use_id })
			if (rollback) {
				await restart("previous")
			}
			const answer = { type: "confirmation", allow: true, deny_message: "" }
			assert.equal(await send(path + "/answer", { id: call.tool_use_id, answer }), "delivered")
			const finished = await send(path + "/recover", resume)
			assert.equal(finished.ok, true, JSON.stringify(finished))
			assert.equal(finished.reply.text, "The report was read once.")
			assert.equal(
				finished.reply.thinking,
				rollback ? null : "I need the report.\n\nThe approved tool returned the report.",
			)
			assert.equal(finished.reply.input_tokens, 19)
			assert.equal(finished.reply.output_tokens, 7)
			await restart()
			assert.deepEqual(await send(path + "/recover", resume), finished)
			assert.equal(await send(path + "/workspace-count", {}), 1)
			assert.equal(await send(path + "/model-admissions", {}), 2)
			assert.deepEqual(await send(path + "/native-fixture", {}), {
				calls: 2,
				dispatches: 2,
				callbacks: [404, 404, 204, 204],
			})
		} else if (mode === "native-receipt") {
			assert.equal(recovery.ok, true, JSON.stringify(recovery))
			assert.equal(recovery.reply.text, "This request was refused.")
			assert.deepEqual(recovery.reply.stop_reason, { type: "refusal" })
			assert.equal(recovery.reply.input_tokens, 19)
			assert.equal(recovery.reply.output_tokens, 7)
		} else {
			assert.deepEqual(recovery, {
				ok: false,
				error: { _tag: "TurnInterrupted", model_usage: { input_tokens: 19, output_tokens: 7 } },
			})
		}
		process.stdout.write("Installed native step recovery " + mode + " passed.\n")
	}
}
