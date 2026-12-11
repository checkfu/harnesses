import assert from "node:assert/strict"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { it } from "node:test"
import {
	NATIVE_ANTIGRAVITY_G2,
	NATIVE_ANTIGRAVITY_LAZY_TOOLS,
	NATIVE_CLAUDE_G2,
	NATIVE_CLAUDE_USER_IMAGES,
	NATIVE_CODEX_G2,
	NATIVE_CODEX_USER_IMAGES,
	NATIVE_GROK_G2,
	NATIVE_MANAGED_USER_IMAGES,
	NATIVE_PARALLEL_TOOL_PAUSES,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_REATTACH,
	NATIVE_STEP_RECEIPTS,
	NATIVE_TOOL_HISTORY,
} from "../../src/Protocol/Native.ts"
import { createNativeStepServer } from "../src/StepServer.ts"

await it("advertises all container engine capabilities expected by harnessCapabilities", async () => {
	const token = "capabilities-conformance-token"
	const server = createNativeStepServer(
		token,
		async () => ({ type: "reply", text: "ok" }),
		async () => undefined,
	)
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	try {
		const { port } = server.address() as AddressInfo
		const response = await fetch(`http://127.0.0.1:${port}/capabilities`, {
			headers: { authorization: `Bearer ${token}` },
		})
		assert.equal(response.status, 200)
		const payload = (await response.json()) as {
			protocol: [number, number]
			features: Array<string>
		}
		assert.deepEqual(payload.protocol, [NATIVE_STEP_PROTOCOL, NATIVE_STEP_PROTOCOL])
		assert.deepEqual(
			[...payload.features].sort(),
			[
				NATIVE_ANTIGRAVITY_G2,
				NATIVE_ANTIGRAVITY_LAZY_TOOLS,
				NATIVE_CLAUDE_G2,
				NATIVE_CLAUDE_USER_IMAGES,
				NATIVE_CODEX_G2,
				NATIVE_CODEX_USER_IMAGES,
				NATIVE_GROK_G2,
				NATIVE_MANAGED_USER_IMAGES,
				NATIVE_PARALLEL_TOOL_PAUSES,
				NATIVE_STEP_REATTACH,
				NATIVE_STEP_RECEIPTS,
				NATIVE_TOOL_HISTORY,
			].sort(),
		)
	} finally {
		server.close()
	}
})
