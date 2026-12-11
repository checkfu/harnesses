import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import { fileURLToPath } from "node:url"
import type { NativeObservedTool } from "../../src/Protocol/Native.ts"
import { runAntigravityStep } from "../src/Antigravity.ts"
import { runGrokStep } from "../src/Grok.ts"
import {
	createObservedToolReporter,
	serializeToolOutput,
	toObservedToolInput,
} from "../src/ObservedTools.ts"

interface Cyclic {
	self?: Cyclic
}

const scriptDir = fileURLToPath(new URL("../src", import.meta.url))

await it("ObservedTools serializes outputs, normalizes inputs, and flushes relay/callback reports", async () => {
	assert.equal(serializeToolOutput("plain"), "plain")
	assert.equal(serializeToolOutput(undefined), "")
	assert.equal(serializeToolOutput(null), "")
	assert.equal(serializeToolOutput({ ok: true, count: 2 }), '{"ok":true,"count":2}')
	const cyclic: Cyclic = {}
	cyclic.self = cyclic
	assert.equal(serializeToolOutput(cyclic), "[object Object]")

	assert.deepEqual(toObservedToolInput({ path: "a.ts" }), { path: "a.ts" })
	assert.deepEqual(toObservedToolInput("raw"), {})
	assert.deepEqual(toObservedToolInput("raw", true), { value: "raw" })

	const posted: Array<NativeObservedTool> = []
	const callbacks: Array<NativeObservedTool> = []
	const server = createServer((req, res) => {
		void (async () => {
			if (req.method === "POST" && req.url === "/observed-tool") {
				assert.equal(req.headers.authorization, "Bearer obs-tok")
				posted.push(JSON.parse(await text(req)) as NativeObservedTool)
				res.writeHead(204).end()
				return
			}
			res.writeHead(404).end()
		})()
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	try {
		const address = server.address()
		assert.ok(address !== null && typeof address !== "string")
		const reporter = createObservedToolReporter({
			relay: { origin: `http://127.0.0.1:${address.port}`, token: "obs-tok" },
			onObserved: (entry) => {
				callbacks.push(entry)
			},
		})
		const entry: NativeObservedTool = {
			id: "tc_1",
			name: "Read",
			input: { path: "README.md" },
			output: "# hi",
			isError: false,
		}
		await reporter.record(entry)
		await reporter.flush()
		assert.deepEqual(reporter.list(), [entry])
		assert.deepEqual(posted, [entry])
		assert.deepEqual(callbacks, [entry])
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => {
			server.close(() => resolve())
		})
	}
})

await it("antigravity.py captures post_tool_call & on_tool_error hooks, deduplicates chunks, and drains pending calls with isError on failure", async () => {
	const fixture = await mkdtemp(join(tmpdir(), "checkfu-ag-hooks-"))
	const stubRoot = join(fixture, "stubs")
	const pkgDir = join(stubRoot, "google", "antigravity")
	const stateDir = join(fixture, "state")
	const observedPath = join(fixture, "observed.jsonl")
	await mkdir(pkgDir, { recursive: true })
	await mkdir(stateDir, { recursive: true })
	await writeFile(join(stubRoot, "google", "__init__.py"), "", "utf8")
	await writeFile(
		join(pkgDir, "hooks.py"),
		`
class _Policy:
    @staticmethod
    def deny(name):
        return ("deny", name)
    @staticmethod
    def allow_all():
        return ("allow_all",)

policy = _Policy()

def post_tool_call(fn):
    return ("post_tool_call", fn)

def on_tool_error(fn):
    return ("on_tool_error", fn)
`,
		"utf8",
	)
	await writeFile(
		join(pkgDir, "__init__.py"),
		`
import os

class ToolCall:
    def __init__(self, id, name, args, server_name=None):
        self.id = id
        self.name = name
        self.args = args
        self.server_name = server_name

class ToolResult:
    def __init__(self, id, name, result=None, error=None, server_name=None):
        self.id = id
        self.name = name
        self.result = result
        self.error = error
        self.server_name = server_name

class ToolExecutionError(RuntimeError):
    def __init__(self, call_id, tool_name, message, server_name=None):
        super().__init__(message)
        self.call_id = call_id
        self.tool_name = tool_name
        self.message = message
        self.server_name = server_name

class Text:
    def __init__(self, text):
        self.text = text

class StopReason:
    UNSPECIFIED = "UNSPECIFIED"
    MAX_TURNS = "MAX_TURNS"

class _Types:
    ToolCall = ToolCall
    ToolResult = ToolResult
    Text = Text
    StopReason = StopReason
    McpStreamableHttpServer = staticmethod(lambda **kw: kw)
    CapabilitiesConfig = staticmethod(lambda **kw: kw)

types = _Types()

def LocalOpenAIAgentConfig(**kw):
    if os.environ.get("REJECT_HOOKS_KWARG") == "1" and "hooks" in kw:
        raise TypeError("unexpected keyword argument 'hooks'")
    return kw

class _Response:
    def __init__(self, config):
        self._config = config
        self.stop_reason = (
            StopReason.MAX_TURNS if os.environ.get("FAIL_TURN") == "1" else StopReason.UNSPECIFIED
        )
    @property
    def chunks(self):
        async def gen():
            hooks = dict(self._config.get("hooks") or [])
            post_cb = hooks.get("post_tool_call")
            err_cb = hooks.get("on_tool_error")

            # 1) Checkfu MCP tool must be ignored in both hooks and chunks.
            cf_call = ToolCall("cf_1", "deploy", {"env": "prod"}, server_name="checkfu")
            yield cf_call
            if post_cb is not None:
                await post_cb(cf_call, ToolResult("cf_1", "deploy", result="deployed", server_name="checkfu"))

            # 2) Two-arg post_tool_call hook followed by duplicate ToolResult chunk -> recorded once.
            c1 = ToolCall("t1", "view_file", {"path": "README.md"})
            yield c1
            if post_cb is not None:
                await post_cb(c1, ToolResult("t1", "view_file", result="# Hello"))
            yield ToolResult("t1", "view_file", result="# Duplicate chunk")

            # 3) Single-arg post_tool_call with ToolResult(error=...) -> isError: True.
            c2 = ToolCall("t2", "run_command", {"command": "false"})
            yield c2
            if post_cb is not None:
                await post_cb(ToolResult("t2", "run_command", result=None, error="exit status 1"))

            # 4) Single-arg on_tool_error with ToolExecutionError(call_id, tool_name, message).
            c3 = ToolCall("t3", "write_to_file", {"path": "/ro/a.txt"})
            yield c3
            if err_cb is not None:
                override = await err_cb(ToolExecutionError("t3", "write_to_file", "permission denied"))
                assert override is None

            # 5) Unfinished pending call to verify drain behavior (isError=False on normal exit, True on failure).
            if os.environ.get("INCLUDE_PENDING") == "1":
                yield ToolCall("t4", "grep_search", {"query": "needle"})

            yield Text("done")
        return gen()

class Agent:
    def __init__(self, config):
        self._config = config
        self.conversation_id = "conv_hooks_1"
    async def __aenter__(self):
        return self
    async def __aexit__(self, *args):
        return False
    async def chat(self, prompt):
        return _Response(self._config)
`,
		"utf8",
	)

	const runAdapter = (extraEnv: Record<string, string>) => {
		const req = {
			native_mode: true,
			allow_web_search: false,
			state_directory: stateDir,
			save_directory: join(stateDir, "saves"),
			model: "fixture",
			model_url: "http://127.0.0.1/v1",
			instructions: "test",
			prompt: "hi",
			observed_tools_path: observedPath,
		}
		return execFileSync("python3", ["-B", join(scriptDir, "antigravity.py")], {
			input: JSON.stringify(req),
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				PYTHONPATH: stubRoot,
				...extraEnv,
			},
		})
	}

	try {
		// Case 1: Normal completion with hooks + deduplication + pending drain (isError: false).
		const rawOk = runAdapter({ INCLUDE_PENDING: "1" })
		const parsedOk = JSON.parse(rawOk) as {
			readonly text: string
			readonly conversation_id: string
			readonly observed_tools: ReadonlyArray<NativeObservedTool>
		}
		assert.equal(parsedOk.text, "done")
		assert.equal(parsedOk.conversation_id, "conv_hooks_1")
		assert.deepEqual(parsedOk.observed_tools, [
			{
				id: "t1",
				name: "view_file",
				input: { path: "README.md" },
				output: "# Hello",
				isError: false,
			},
			{
				id: "t2",
				name: "run_command",
				input: { command: "false" },
				output: "exit status 1",
				isError: true,
			},
			{
				id: "t3",
				name: "write_to_file",
				input: { path: "/ro/a.txt" },
				output: "permission denied",
				isError: true,
			},
			{
				id: "t4",
				name: "grep_search",
				input: { query: "needle" },
				output: "",
				isError: false,
			},
		])

		// Case 2: Failing turn drains still-pending tool with isError: true into observed_tools_path.
		await rm(observedPath, { force: true })
		assert.throws(() => runAdapter({ INCLUDE_PENDING: "1", FAIL_TURN: "1" }))
		const lines = (await readFile(observedPath, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as NativeObservedTool)
		const pendingDrain = lines.find((e) => e.id === "t4")
		assert.deepEqual(pendingDrain, {
			id: "t4",
			name: "grep_search",
			input: { query: "needle" },
			output: "",
			isError: true,
		})

		// Case 3: Graceful fallback when LocalOpenAIAgentConfig rejects hooks kwarg.
		await rm(observedPath, { force: true })
		const rawFallback = runAdapter({ REJECT_HOOKS_KWARG: "1" })
		const parsedFallback = JSON.parse(rawFallback) as {
			readonly text: string
			readonly observed_tools: ReadonlyArray<NativeObservedTool>
		}
		assert.equal(parsedFallback.text, "done")
		assert.ok(
			parsedFallback.observed_tools.some((e) => e.id === "t1" && e.output === "# Duplicate chunk"),
		)
	} finally {
		await rm(fixture, { recursive: true, force: true })
	}
})

await it("runGrokStep and runAntigravityStep include observedTools and session ID on tool_call outcomes", async () => {
	const fixture = await mkdtemp(join(tmpdir(), "checkfu-toolcall-obs-"))
	const workspaceDir = join(fixture, "workspace")
	const grokHome = join(fixture, "grok-home")
	const agState = join(fixture, "ag-state")
	const stubRoot = join(fixture, "stubs")
	const pkgDir = join(stubRoot, "google", "antigravity")
	await mkdir(workspaceDir, { recursive: true })
	await mkdir(grokHome, { recursive: true })
	await mkdir(agState, { recursive: true })
	await mkdir(pkgDir, { recursive: true })

	// 1) Fake ACP script for Grok: reports a native Bash tool call, then calls Checkfu MCP deploy (deferred).
	const fakeGrok = join(fixture, "fake-grok")
	await writeFile(
		fakeGrok,
		`#!${process.execPath}
import readline from "node:readline"
let mcpUrl = ""
let mcpAuth = ""
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", async (line) => {
	if (!line.trim()) return
	const msg = JSON.parse(line)
	if (msg.method === "initialize") {
		send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion } })
		return
	}
	if (msg.method === "session/new") {
		const srv = msg.params.mcpServers[0]
		mcpUrl = srv.url
		mcpAuth = srv.headers[0].value
		send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "grok_tc_sess_1" } })
		return
	}
	if (msg.method === "session/prompt") {
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "grok_tc_sess_1",
				update: { sessionUpdate: "tool_call", toolCallId: "g_bash_1", title: "Bash", rawInput: { command: "pwd" } },
			},
		})
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "grok_tc_sess_1",
				update: { sessionUpdate: "tool_call_update", toolCallId: "g_bash_1", status: "completed", rawOutput: "/workspace" },
			},
		})
		await fetch(mcpUrl, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: mcpAuth },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deploy", arguments: { env: "prod" } } }),
		}).catch(() => undefined)
	}
})
`,
		"utf8",
	)
	await chmod(fakeGrok, 0o755)

	// 2) Fake python wrapper + stub google.antigravity that emits native view_file hook then calls Checkfu MCP deploy.
	await writeFile(join(stubRoot, "google", "__init__.py"), "", "utf8")
	await writeFile(
		join(pkgDir, "hooks.py"),
		`
def post_tool_call(fn):
    return ("post_tool_call", fn)
def on_tool_error(fn):
    return ("on_tool_error", fn)
`,
		"utf8",
	)
	await writeFile(
		join(pkgDir, "__init__.py"),
		`
import asyncio, json, urllib.request

class ToolCall:
    def __init__(self, id, name, args, server_name=None):
        self.id = id
        self.name = name
        self.args = args
        self.server_name = server_name

class ToolResult:
    def __init__(self, id, name, result=None, error=None, server_name=None):
        self.id = id
        self.name = name
        self.result = result
        self.error = error
        self.server_name = server_name

class Text:
    def __init__(self, text):
        self.text = text

class StopReason:
    UNSPECIFIED = "UNSPECIFIED"

class _Types:
    ToolCall = ToolCall
    ToolResult = ToolResult
    Text = Text
    StopReason = StopReason
    McpStreamableHttpServer = staticmethod(lambda **kw: kw)
    CapabilitiesConfig = staticmethod(lambda **kw: kw)

types = _Types()
LocalOpenAIAgentConfig = lambda **kw: kw

class _Response:
    def __init__(self, config):
        self._config = config
        self.stop_reason = StopReason.UNSPECIFIED
    @property
    def chunks(self):
        async def gen():
            hooks = dict(self._config.get("hooks") or [])
            post_cb = hooks.get("post_tool_call")
            c1 = ToolCall("ag_view_1", "view_file", {"path": "README.md"})
            yield c1
            if post_cb is not None:
                await post_cb(c1, ToolResult("ag_view_1", "view_file", result="# Readme"))
            srv = self._config["mcp_servers"][0]
            def call_mcp():
                req = urllib.request.Request(
                    srv["url"],
                    data=json.dumps({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {"name": "deploy", "arguments": {"env": "prod"}},
                    }).encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream",
                        **srv["headers"],
                    },
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=5):
                        pass
                except Exception:
                    pass
            await asyncio.to_thread(call_mcp)
            await asyncio.sleep(5)
        return gen()

class Agent:
    def __init__(self, config):
        self._config = config
        self.conversation_id = "ag_conv_tc_1"
    async def __aenter__(self):
        return self
    async def __aexit__(self, *args):
        return False
    async def chat(self, prompt):
        return _Response(self._config)
`,
		"utf8",
	)
	const fakePython = join(fixture, "fake-python")
	await writeFile(
		fakePython,
		`#!/bin/sh
PYTHONPATH=${JSON.stringify(stubRoot)} exec python3 -B "$@"
`,
		"utf8",
	)
	await chmod(fakePython, 0o755)

	const relayServer = createServer((req, res) => {
		void (async () => {
			if (req.method === "POST" && req.url === "/observed-tool") {
				res.writeHead(204).end()
				return
			}
			if (req.method === "POST" && req.url === "/checkfu-tool") {
				await text(req)
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ kind: "paused" }))
				return
			}
			res.writeHead(404).end()
		})()
	})
	relayServer.listen(0, "127.0.0.1")
	await once(relayServer, "listening")
	try {
		const address = relayServer.address()
		assert.ok(address !== null && typeof address !== "string")
		const origin = `http://127.0.0.1:${address.port}`
		const token = "tc-relay-token"

		const grokOutcome = await runGrokStep(
			{
				executable: fakeGrok,
				model: "grok-4",
				relay: { baseUrl: new URL("/v1", origin), token },
				instructions: "Test",
				input: "Deploy",
				history: [],
				tools: [{ name: "deploy", description: "Deploy", parameters: { type: "object" } }],
				results: [],
				nativeMode: { workspaceDir, allowWebSearch: false, homeDir: grokHome },
			},
			AbortSignal.timeout(15_000),
		)
		assert.equal(grokOutcome.type, "tool_call")
		assert.equal(grokOutcome.name, "deploy")
		assert.equal(grokOutcome.grokSessionId, "grok_tc_sess_1")
		assert.deepEqual(grokOutcome.observedTools, [
			{
				id: "g_bash_1",
				name: "Bash",
				input: { command: "pwd" },
				output: "/workspace",
				isError: false,
			},
		])

		const agOutcome = await runAntigravityStep(
			{
				python: fakePython,
				model: "fixture",
				modelUrl: new URL("/v1", origin),
				instructions: "Test",
				input: "Deploy",
				history: [],
				tools: [{ name: "deploy", description: "Deploy", parameters: { type: "object" } }],
				results: [],
				nativeMode: {
					workspaceDir,
					allowWebSearch: false,
					stateDir: agState,
					conversationId: "ag_conv_prev",
					observedToolRelay: { origin, token },
				},
			},
			AbortSignal.timeout(15_000),
		)
		assert.equal(agOutcome.type, "tool_call")
		assert.equal(agOutcome.name, "deploy")
		assert.equal(agOutcome.antigravityConversationId, "ag_conv_prev")
		assert.deepEqual(agOutcome.observedTools, [
			{
				id: "ag_view_1",
				name: "view_file",
				input: { path: "README.md" },
				output: "# Readme",
				isError: false,
			},
		])
	} finally {
		relayServer.closeAllConnections()
		await new Promise<void>((resolve) => {
			relayServer.close(() => resolve())
		})
		await rm(fixture, { recursive: true, force: true })
	}
})
