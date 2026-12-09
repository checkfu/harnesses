import { client, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { it } from "node:test"
import { isNativeEngineFailure } from "../../src/Protocol/Native.ts"
import { runAcpProcess } from "../src/AcpProcess.ts"
import { runAcpSession } from "../src/AcpSession.ts"

const helper = `
	const { createServer } = require("node:http")
	process.on("SIGTERM", () => {})
	const server = createServer((_request, response) => response.end("running"))
	server.listen(0, "127.0.0.1", () => process.send(server.address().port))
	setTimeout(() => process.exit(0), 8000).unref()
`

const fixture = `
	import { spawn } from "node:child_process"
	import { createInterface } from "node:readline"

	const send = (message, written) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n", written)
	const input = createInterface({ input: process.stdin })
	input.on("line", (line) => {
		const message = JSON.parse(line)
		if (message.method === "initialize") {
			if (process.argv[1] === "exit-on-initialize") process.exit(9)
			send({ id: message.id, result: { protocolVersion: 1 } })
		}
		if (message.method === "session/prompt") {
			const sessionId = message.params.sessionId
			const update = (text) => ({
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
				},
			})
			const result = { id: message.id, result: { stopReason: "end_turn" } }
			if (sessionId === "exit-with-helper" || sessionId === "reply-with-helper" || sessionId === "exit-with-detached-helper") {
				const child = spawn(process.execPath, ["--eval", ${JSON.stringify(helper)}], {
					detached: sessionId === "exit-with-detached-helper",
					stdio: ["ignore", "inherit", "ignore", "ipc"],
				})
				child.once("message", (port) => {
					const started = update(JSON.stringify({ pid: child.pid, port }))
					if (sessionId === "reply-with-helper") {
						send(started)
						for (let index = 0; index < 16; index += 1) send(update("buffered"))
						send(result, () => process.exit(9))
					} else {
						send(started, () => process.exit(9))
					}
				})
				return
			}
			if (sessionId === "exit-before-reply") {
				send(update("observed"), () => process.exit(9))
				return
			}
			if (sessionId === "reply-before-exit") {
				send(update("observed"))
				send(result, () => process.exit(0))
				return
			}
			send(update("observed"))
			if (sessionId !== "held-session") {
				send(result)
			}
		}
	})
`

const processOptions = {
	executable: process.execPath,
	args: ["--input-type=module", "--eval", fixture],
	cwd: process.cwd(),
	env: {},
}

await it("reads streamed ACP updates and the turn result from a subprocess", async () => {
	const chunks: Array<string> = []
	const app = client().onNotification("session/update", ({ params: { update } }) => {
		if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
			chunks.push(update.content.text)
		}
	})
	const outcome = await runAcpProcess(
		{ ...processOptions, signal: AbortSignal.timeout(5000) },
		app,
		async (agent) => {
			const initialized = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION })
			assert.equal(initialized.protocolVersion, PROTOCOL_VERSION)
			return agent.request("session/prompt", { sessionId: "new-session", prompt: [] })
		},
	)
	assert.equal(outcome.stopReason, "end_turn")
	assert.deepEqual(chunks, ["observed"])
})

await it("terminates the engine when the host aborts a pending ACP request", async () => {
	const controller = new AbortController()
	const reason = new Error("cancelled by test")
	const app = client().onNotification("session/update", () => {
		controller.abort(reason)
	})
	const outcome = runAcpProcess(
		{ ...processOptions, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) },
		app,
		(agent) => agent.request("session/prompt", { sessionId: "held-session", prompt: [] }),
	)
	await assert.rejects(outcome, (error: unknown) => error === reason)
})

await it("rejects an initialize request when the engine cannot start", async () => {
	const outcome = runAcpProcess(
		{
			...processOptions,
			executable: process.execPath + ".missing",
			signal: AbortSignal.timeout(5000),
		},
		client(),
		(agent) => agent.request("initialize", { protocolVersion: PROTOCOL_VERSION }),
	)
	await assert.rejects(outcome, { message: "Could not start the ACP engine." })
})

await it("rejects an initialize request when the engine exits before replying", async () => {
	const outcome = runAcpProcess(
		{
			...processOptions,
			args: [...processOptions.args, "exit-on-initialize"],
			signal: AbortSignal.timeout(5000),
		},
		client(),
		(agent) => agent.request("initialize", { protocolVersion: PROTOCOL_VERSION }),
	)
	await assert.rejects(outcome, /ACP connection closed/u)
})

await it("rejects a prompt when the engine exits and accepts a fresh engine's final reply", async () => {
	const chunks: Array<string> = []
	const app = client().onNotification("session/update", ({ params: { update } }) => {
		if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
			chunks.push(update.content.text)
		}
	})
	const outcome = runAcpProcess(
		{ ...processOptions, signal: AbortSignal.timeout(5000) },
		app,
		(agent) => agent.request("session/prompt", { sessionId: "exit-before-reply", prompt: [] }),
	)
	await assert.rejects(outcome, /ACP connection closed/u)
	assert.deepEqual(chunks, ["observed"])
	const next = await runAcpProcess(
		{ ...processOptions, signal: AbortSignal.timeout(5000) },
		app,
		(agent) => agent.request("session/prompt", { sessionId: "reply-before-exit", prompt: [] }),
	)
	assert.equal(next.stopReason, "end_turn")
	assert.deepEqual(chunks, ["observed", "observed"])
})

const readHelper = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, port: Schema.Int })),
)

for (const sessionId of [
	"exit-with-helper",
	"reply-with-helper",
	"exit-with-detached-helper",
] as const) {
	await it(
		`settles a prompt when the engine exits in ${sessionId}`,
		{ timeout: 12_000 },
		async (test) => {
			const controller = new AbortController()
			const safetyError = new Error("ACP prompt waited for the test abort")
			let deadline: ReturnType<typeof setTimeout> | undefined
			let helperInfo: ReturnType<typeof readHelper> | undefined
			const chunks: Array<string> = []
			const app = client().onNotification("session/update", ({ params: { update } }) => {
				if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
					if (helperInfo === undefined) {
						helperInfo = readHelper(update.content.text)
						deadline = setTimeout(() => controller.abort(safetyError), 3500)
					} else {
						chunks.push(update.content.text)
					}
				}
			})
			test.after(() => {
				clearTimeout(deadline)
				if (helperInfo !== undefined) {
					try {
						process.kill(helperInfo.pid, "SIGKILL")
					} catch (error) {
						if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
							throw error
						}
					}
				}
			})
			const outcome = runAcpProcess(
				{
					...processOptions,
					signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
				},
				app,
				(agent) => agent.request("session/prompt", { sessionId, prompt: [] }),
			)
			if (sessionId === "reply-with-helper") {
				assert.equal((await outcome).stopReason, "end_turn")
				assert.deepEqual(chunks, Array<string>(16).fill("buffered"))
			} else {
				const message =
					sessionId === "exit-with-detached-helper"
						? "ACP engine output did not close."
						: "ACP connection closed"
				await assert.rejects(outcome, { message })
			}
			assert.ok(helperInfo)
			assert.equal(controller.signal.aborted, false)
			const helperUrl = `http://127.0.0.1:${helperInfo.port}`
			const probe = fetch(helperUrl, { signal: AbortSignal.timeout(1000) })
			if (sessionId === "exit-with-detached-helper") {
				assert.equal(await (await probe).text(), "running")
			} else {
				await assert.rejects(probe, TypeError)
			}
		},
	)
}

const sessionFailureFixture = `
	import { createInterface } from "node:readline"
	const mode = process.argv[1]
	const sentinel = process.argv[2]
	const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
	const input = createInterface({ input: process.stdin })
	input.on("line", (line) => {
		const message = JSON.parse(line)
		if (message.method === "initialize") {
			if (mode === "init-exit") {
				process.stderr.write("stderr-secret=" + sentinel + "\\n")
				process.exit(7)
			}
			if (mode === "init-kill") {
				process.stderr.write("stderr-secret=" + sentinel + "\\n")
				process.kill(process.pid, "SIGKILL")
				return
			}
			if (mode === "protocol-mismatch") {
				send({ id: message.id, result: { protocolVersion: 999 } })
				return
			}
			send({ id: message.id, result: { protocolVersion: 1 } })
			return
		}
		if (message.method === "session/new") {
			if (mode === "session-exit") {
				process.stderr.write("stderr-secret=" + sentinel + "\\n")
				process.exit(8)
			}
			if (mode === "session-rpc-error") {
				send({ id: message.id, error: { code: -32603, message: "rpc-secret=" + sentinel } })
				return
			}
			send({ id: message.id, result: { sessionId: "sess-1" } })
			return
		}
		if (message.method === "session/prompt") {
			if (mode === "prompt-exit") {
				process.stderr.write("stderr-secret=" + sentinel + "\\n")
				process.exit(9)
			}
			if (mode === "prompt-rpc-error") {
				send({ id: message.id, error: { code: -32603, message: "rpc-secret=" + sentinel } })
				return
			}
			send({ id: message.id, result: { stopReason: "end_turn" } })
		}
	})
`

await it("classifies ACP failures into closed-set reasons without exposing stderr or vendor error text", async () => {
	const sentinel = "BASIC_SECRET_TOKEN_DO_NOT_LEAK_94827"
	const logged: Array<string> = []
	const originalConsoleError = console.error
	console.error = (...args: ReadonlyArray<unknown>) => {
		logged.push(args.map((arg) => String(arg)).join(" "))
	}
	try {
		const cases = [
			{
				mode: "spawn-missing",
				executable: `${process.execPath}.missing`,
				expected: "acp_spawn_failure",
			},
			{ mode: "init-exit", executable: process.execPath, expected: "acp_initialize_exit" },
			{ mode: "init-kill", executable: process.execPath, expected: "acp_process_killed" },
			{
				mode: "protocol-mismatch",
				executable: process.execPath,
				expected: "acp_protocol_mismatch",
			},
			{ mode: "session-exit", executable: process.execPath, expected: "acp_session_exit" },
			{ mode: "session-rpc-error", executable: process.execPath, expected: "acp_session_failure" },
			{ mode: "prompt-exit", executable: process.execPath, expected: "acp_prompt_exit" },
			{ mode: "prompt-rpc-error", executable: process.execPath, expected: "acp_prompt_failure" },
		] as const

		for (const testCase of cases) {
			let caught: unknown
			try {
				await runAcpSession({
					process: {
						executable: testCase.executable,
						args: ["--input-type=module", "--eval", sessionFailureFixture, testCase.mode, sentinel],
						cwd: process.cwd(),
						env: {},
						signal: AbortSignal.timeout(5000),
					},
					mcpServers: [],
					prompt: [{ type: "text", text: "hello" }],
					allowTool: () => false,
				})
			} catch (error) {
				caught = error
			}
			assert.ok(
				isNativeEngineFailure(caught),
				`Expected NativeEngineFailure for ${testCase.mode}, got ${String(caught)}`,
			)
			assert.equal(caught.reason, testCase.expected)
			assert.equal(String(caught).includes(sentinel), false)
			assert.equal(JSON.stringify(caught).includes(sentinel), false)
		}
		assert.equal(logged.join("\n").includes(sentinel), false)
	} finally {
		console.error = originalConsoleError
	}
})
