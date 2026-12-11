import assert from "node:assert/strict"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { runAntigravityStep } from "../src/Antigravity.ts"
import { runGrokStep } from "../src/Grok.ts"

const ANTIGRAVITY_STUB = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs"
const input = JSON.parse(readFileSync(0, "utf8"))
const logPath = process.env.STUB_LOG_PATH
if (logPath) {
	writeFileSync(
		logPath,
		JSON.stringify({
			conversation_id: input.conversation_id ?? null,
			prompt: input.prompt,
			hasReservedSecret: Boolean(
				process.env.ANTHROPIC_AUTH_TOKEN ||
					process.env.CHECKFU_NATIVE_TOKEN ||
					process.env.AMBIENT_HOST_PROVIDER_SECRET,
			),
		}),
	)
}
const parsed = (() => {
	try {
		return JSON.parse(input.prompt)
	} catch {
		return null
	}
})()
if (parsed && Array.isArray(parsed.completed_tool_calls) && parsed.completed_tool_calls.length > 0) {
	const first = parsed.completed_tool_calls[0]
	process.stdout.write(
		JSON.stringify({
			text: \`antigravity-resumed:\${first.id}:\${first.name}:\${first.result}\`,
			conversation_id: "ag-conv-resumed",
		}) + "\\n",
	)
	process.exit(0)
}
// Step 1: call Checkfu MCP tool to trigger approval pause.
await fetch(input.mcp_url, {
	method: "POST",
	headers: {
		accept: "application/json, text/event-stream",
		authorization: "Bearer " + input.mcp_token,
		"content-type": "application/json",
		"mcp-protocol-version": "2025-11-25",
	},
	body: JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "mail__send_email", arguments: { to: "ops@example.com" } },
	}),
})
`

const GROK_ACP_STUB = `#!/usr/bin/env node
import { writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
const logPath = process.env.STUB_LOG_PATH
const rl = createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")
let mcpUrl = ""
let mcpToken = ""
let sawLoadSession = false
rl.on("line", async (line) => {
	const trimmed = line.trim()
	if (!trimmed) return
	const req = JSON.parse(trimmed)
	if (req.method === "initialize") {
		send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
		return
	}
	if (req.method === "session/load") {
		sawLoadSession = true
		const server = req.params?.mcpServers?.[0]
		mcpUrl = server?.url ?? ""
		mcpToken = server?.headers?.[0]?.value ?? ""
		send({ jsonrpc: "2.0", id: req.id, result: {} })
		return
	}
	if (req.method === "session/new") {
		const server = req.params?.mcpServers?.[0]
		mcpUrl = server?.url ?? ""
		mcpToken = server?.headers?.[0]?.value ?? ""
		send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "grok-sess-fresh" } })
		return
	}
	if (req.method === "session/prompt") {
		const text = req.params?.prompt?.find((b) => b.type === "text")?.text ?? ""
		if (logPath) {
			writeFileSync(
				logPath,
				JSON.stringify({
					sawLoadSession,
					prompt: text,
					hasReservedSecret: Boolean(
						process.env.ANTHROPIC_AUTH_TOKEN ||
							process.env.CHECKFU_NATIVE_TOKEN ||
							process.env.AMBIENT_HOST_PROVIDER_SECRET,
					),
				}),
			)
		}
		let parsed = null
		try {
			parsed = JSON.parse(text)
		} catch {}
		if (parsed && Array.isArray(parsed.completed_tool_calls) && parsed.completed_tool_calls.length > 0) {
			const first = parsed.completed_tool_calls[0]
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: req.params.sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: \`grok-resumed:\${first.id}:\${first.name}:\${first.result}\`,
						},
					},
				},
			})
			send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } })
			return
		}
		// Step 1: call Checkfu MCP tool to trigger approval pause.
		await fetch(mcpUrl, {
			method: "POST",
			headers: {
				accept: "application/json, text/event-stream",
				authorization: mcpToken,
				"content-type": "application/json",
				"mcp-protocol-version": "2025-11-25",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "mail__send_email", arguments: { to: "ops@example.com" } },
			}),
		}).catch(() => undefined)
	}
})
`

const createPauseRelay = async () => {
	const server = createServer((req, res) => {
		if (req.method === "POST" && req.url === "/checkfu-tool") {
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ kind: "paused" }))
			return
		}
		res.writeHead(204).end()
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	assert.ok(address !== null && typeof address !== "string")
	return {
		origin: `http://127.0.0.1:${address.port}`,
		close: async () => {
			server.closeAllConnections()
			await new Promise<void>((resolve) => {
				server.close(() => resolve())
			})
		},
	}
}

await it(
	"Antigravity step 1 pause and step 2 resume match identically across uninterrupted run vs container replacement",
	{ timeout: 30_000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "checkfu-ag-resume-"))
		const relay = await createPauseRelay()
		try {
			const stub = join(root, "fake-python.mjs")
			await writeFile(stub, ANTIGRAVITY_STUB, "utf8")
			await chmod(stub, 0o755)
			const tools = [
				{
					name: "mail__send_email",
					description: "Send an email.",
					parameters: { type: "object", properties: { to: { type: "string" } } },
				},
			]

			for (const mode of ["uninterrupted", "container-replaced"] as const) {
				const stateDir1 = join(root, `${mode}-state-1`)
				const workspaceDir1 = join(root, `${mode}-ws-1`)
				const log1 = join(root, `${mode}-log-1.json`)
				const log2 = join(root, `${mode}-log-2.json`)
				await mkdir(stateDir1, { recursive: true })
				await mkdir(workspaceDir1, { recursive: true })

				const step1 = await runAntigravityStep(
					{
						python: stub,
						model: "gemini-2.5-pro",
						modelUrl: new URL("/v1", relay.origin),
						instructions: "Send the email.",
						input: "Email ops@example.com",
						history: [],
						tools,
						results: [],
						env: {
							STUB_LOG_PATH: log1,
							ANTHROPIC_AUTH_TOKEN: "must-be-stripped-reserved-key",
						},
						nativeMode: {
							workspaceDir: workspaceDir1,
							allowWebSearch: false,
							stateDir: stateDir1,
							observedToolRelay: { origin: relay.origin, token: "relay-tok" },
						},
					},
					AbortSignal.timeout(15_000),
				)
				assert.equal(step1.type, "tool_call")
				assert.equal(step1.name, "mail__send_email")
				assert.deepEqual(step1.arguments, { to: "ops@example.com" })

				// On container replacement, destroy old state dir and mount a fresh one.
				const stateDir2 = mode === "container-replaced" ? join(root, `${mode}-state-2`) : stateDir1
				const workspaceDir2 =
					mode === "container-replaced" ? join(root, `${mode}-ws-2`) : workspaceDir1
				if (mode === "container-replaced") {
					await rm(stateDir1, { recursive: true, force: true })
					await mkdir(stateDir2, { recursive: true })
					await mkdir(workspaceDir2, { recursive: true })
				}

				const step2 = await runAntigravityStep(
					{
						python: stub,
						model: "gemini-2.5-pro",
						modelUrl: new URL("/v1", relay.origin),
						instructions: "Send the email.",
						input: "Email ops@example.com",
						history: [],
						tools,
						results: [
							{
								id: step1.id,
								name: step1.name,
								arguments: step1.arguments,
								text: "email-sent-ok",
								isError: false,
							},
						],
						env: {
							STUB_LOG_PATH: log2,
							ANTHROPIC_AUTH_TOKEN: "must-be-stripped-reserved-key",
						},
						nativeMode: {
							workspaceDir: workspaceDir2,
							allowWebSearch: false,
							stateDir: stateDir2,
							conversationId: "stale-conv-id-from-container-1",
							observedToolRelay: { origin: relay.origin, token: "relay-tok" },
						},
					},
					AbortSignal.timeout(15_000),
				)
				assert.equal(step2.type, "reply")
				assert.equal(step2.text, `antigravity-resumed:${step1.id}:mail__send_email:email-sent-ok`)

				const recorded = JSON.parse(await readFile(log2, "utf8")) as {
					conversation_id: string | null
					hasReservedSecret: boolean
				}
				// Step 2 with results must NOT try to resume a stale container-local conversation ID.
				assert.equal(recorded.conversation_id, null)
				// Reserved/ambient host secrets must never leak into the container process env.
				assert.equal(recorded.hasReservedSecret, false)
			}
		} finally {
			await relay.close()
			await rm(root, { recursive: true, force: true })
		}
	},
)

await it(
	"Grok step 1 pause and step 2 resume match identically across uninterrupted run vs container replacement",
	{ timeout: 30_000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "checkfu-grok-resume-"))
		const relay = await createPauseRelay()
		try {
			const stub = join(root, "fake-grok.mjs")
			await writeFile(stub, GROK_ACP_STUB, "utf8")
			await chmod(stub, 0o755)
			const tools = [
				{
					name: "mail__send_email",
					description: "Send an email.",
					parameters: { type: "object", properties: { to: { type: "string" } } },
				},
			]

			for (const mode of ["uninterrupted", "container-replaced"] as const) {
				const home1 = join(root, `${mode}-home-1`)
				const ws1 = join(root, `${mode}-ws-1`)
				const log1 = join(root, `${mode}-log-1.json`)
				const log2 = join(root, `${mode}-log-2.json`)
				await mkdir(home1, { recursive: true })
				await mkdir(ws1, { recursive: true })

				const step1 = await runGrokStep(
					{
						executable: stub,
						model: "grok-4",
						relay: { baseUrl: new URL("/v1", relay.origin), token: "relay-tok" },
						instructions: "Send the email.",
						input: "Email ops@example.com",
						history: [],
						tools,
						results: [],
						env: {
							STUB_LOG_PATH: log1,
							ANTHROPIC_AUTH_TOKEN: "must-be-stripped-reserved-key",
						},
						nativeMode: {
							workspaceDir: ws1,
							allowWebSearch: false,
							homeDir: home1,
						},
					},
					AbortSignal.timeout(15_000),
				)
				assert.equal(step1.type, "tool_call")
				assert.equal(step1.name, "mail__send_email")
				assert.deepEqual(step1.arguments, { to: "ops@example.com" })

				const home2 = mode === "container-replaced" ? join(root, `${mode}-home-2`) : home1
				const ws2 = mode === "container-replaced" ? join(root, `${mode}-ws-2`) : ws1
				if (mode === "container-replaced") {
					await rm(home1, { recursive: true, force: true })
					await mkdir(home2, { recursive: true })
					await mkdir(ws2, { recursive: true })
				}

				const step2 = await runGrokStep(
					{
						executable: stub,
						model: "grok-4",
						relay: { baseUrl: new URL("/v1", relay.origin), token: "relay-tok" },
						instructions: "Send the email.",
						input: "Email ops@example.com",
						history: [],
						tools,
						results: [
							{
								id: step1.id,
								name: step1.name,
								arguments: step1.arguments,
								text: "email-sent-ok",
								isError: false,
							},
						],
						env: {
							STUB_LOG_PATH: log2,
							ANTHROPIC_AUTH_TOKEN: "must-be-stripped-reserved-key",
						},
						nativeMode: {
							workspaceDir: ws2,
							allowWebSearch: false,
							homeDir: home2,
							sessionId: "stale-grok-session-from-container-1",
						},
					},
					AbortSignal.timeout(15_000),
				)
				assert.equal(step2.type, "reply")
				assert.equal(step2.text, `grok-resumed:${step1.id}:mail__send_email:email-sent-ok`)

				const recorded = JSON.parse(await readFile(log2, "utf8")) as {
					sawLoadSession: boolean
					hasReservedSecret: boolean
				}
				// Step 2 with results must start a clean ACP session with authoritative completed_tool_calls.
				assert.equal(recorded.sawLoadSession, false)
				assert.equal(recorded.hasReservedSecret, false)
			}
		} finally {
			await relay.close()
			await rm(root, { recursive: true, force: true })
		}
	},
)
