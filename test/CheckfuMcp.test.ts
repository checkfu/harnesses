import { describe, expect, it } from "vitest"
import type * as Schema from "effect/Schema"
import {
	CHECKFU_MCP_DEFERRED_META,
	createCheckfuMcpHandler,
} from "../src/Harness/Native/CheckfuMcp.ts"
import { createObservedToolLedger } from "../src/Harness/Native/ObservedTools.ts"
import { makeWaitOrchestrator } from "../src/Harness/Native/WaitOrchestrator.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

const sampleTurn: HarnessTurnRequest = {
	operationId: "turn:1",
	turn: 1,
	provider: "anthropic",
	modelId: "claude-sonnet-4-5",
	system: "Be concise.",
	text: "Test Checkfu MCP.",
	unpublishedOperationIds: [],
}

const mcpPost = (
	handler: ReturnType<typeof createCheckfuMcpHandler>,
	body: Schema.JsonObject,
	token = "lease-token",
) =>
	handler.fetch(
		new Request("http://checkfu-native.internal/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(body),
		}),
	)

describe("Unified Checkfu MCP server", () => {
	it("filters native workspace builtins, exposes Checkfu tools + live memory + bounded files, and records observed events", async () => {
		const memoryStore = new Map<string, { key: string; content: string; sha256: string }>()
		const observed = createObservedToolLedger(1)
		const tools: HarnessToolHost = {
			list: async () => [
				{
					name: "bash",
					description: "native builtin should be excluded",
					parameters: { type: "object", properties: {} },
				},
				{
					name: "read",
					description: "native builtin should be excluded",
					parameters: { type: "object", properties: {} },
				},
				{
					name: "save_artifact",
					description: "Save a durable Session artifact.",
					parameters: {
						type: "object",
						properties: { name: { type: "string" } },
						required: ["name"],
					},
				},
				{
					name: "mcp_slack_post",
					description: "Post to Slack.",
					parameters: {
						type: "object",
						properties: { text: { type: "string" } },
						required: ["text"],
					},
				},
			],
			call: async (_turn, call) => ({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: `ran:${call.name}` }] },
			}),
		}

		const handler = createCheckfuMcpHandler({
			turn: sampleTurn,
			tools,
			observed,
			signal: new AbortController().signal,
			authorize: (req) => req.headers.get("authorization") === "Bearer lease-token",
			active: () => true,
			memory: {
				read: async (key) => memoryStore.get(key),
				write: async (key, content) => {
					const entry = { key, content, sha256: `sha256:${content.length}` }
					memoryStore.set(key, entry)
					return entry
				},
				list: async (prefix) =>
					[...memoryStore.values()].filter((e) => prefix === undefined || e.key.startsWith(prefix)),
				delete: async (key) => memoryStore.delete(key),
			},
			files: {
				readUpload: async (path) => ({ text: `upload:${path}`, truncated: false, totalBytes: 12 }),
				readArtifact: async (id) => ({ text: `artifact:${id}`, truncated: false, totalBytes: 12 }),
				copyUploadToWorkspace: async (_uploadPath, workspacePath) => ({ workspacePath, bytes: 12 }),
			},
		})

		// Unauthorized token is rejected with 404.
		const unauth = await mcpPost(
			handler,
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			"bad-token",
		)
		expect(unauth.status).toBe(404)

		// tools/list excludes bash/read and includes Checkfu tools + memory + files.
		const listRes = await mcpPost(handler, { jsonrpc: "2.0", id: 1, method: "tools/list" })
		expect(listRes.status).toBe(200)
		const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
		const names = listJson.result.tools.map((t) => t.name)
		expect(names).not.toContain("bash")
		expect(names).not.toContain("read")
		expect(names).toEqual(
			expect.arrayContaining([
				"save_artifact",
				"mcp_slack_post",
				"memory_read",
				"memory_write",
				"memory_list",
				"memory_delete",
				"read_upload",
				"read_artifact",
				"copy_upload_to_workspace",
			]),
		)

		// Live memory write + immediate read.
		const writeRes = await mcpPost(handler, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "memory_write", arguments: { key: "notes/plan", content: "v1" } },
		})
		expect(writeRes.status).toBe(200)
		expect(memoryStore.get("notes/plan")?.sha256).toBe("sha256:2")

		// Path traversal in read_upload is rejected cleanly.
		const badPath = await mcpPost(handler, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "read_upload", arguments: { path: "../etc/passwd" } },
		})
		const badJson = (await badPath.json()) as { result: { isError: boolean } }
		expect(badJson.result.isError).toBe(true)

		// Host tool call executes and records an observed tool pair.
		const hostRes = await mcpPost(handler, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "save_artifact", arguments: { name: "report.md" } },
		})
		const hostJson = (await hostRes.json()) as { result: { content: Array<{ text: string }> } }
		expect(hostJson.result.content[0]?.text).toBe("ran:save_artifact")

		const events = observed.flush()
		expect(events).toHaveLength(6) // 3 calls * [tool_use, tool_result]
	})

	it("integrates with WaitOrchestrator for both warm inline answers and cold deferred waits", async () => {
		const kv = new Map<string, unknown>()
		const storage = {
			kv: {
				get: <Value>(key: string) => kv.get(key) as Value | undefined,
				put: (key: string, value: unknown) => {
					kv.set(key, structuredClone(value))
				},
				delete: (key: string) => kv.delete(key),
			},
			list: async <Value>() => new Map(kv.entries()) as Map<string, Value>,
			sync: async () => {},
		}
		const paused: Array<string> = []
		const orchestrator = makeWaitOrchestrator({
			storage,
			warmWindowMs: 30,
			onPause: (action) => {
				paused.push(action.tool_use_id)
			},
			executeApproved: async () => ({
				isError: false,
				content: [{ type: "text", text: "approved-exec-ok" }],
			}),
		})

		const tools: HarnessToolHost = {
			list: async () => [
				{
					name: "deploy",
					description: "Deploy service.",
					parameters: { type: "object", properties: {} },
				},
			],
			call: async (_turn, call) => ({
				kind: "paused",
				action: {
					tool_use_id: call.id,
					awaits: "confirmation",
					name: call.name,
					mcp_server_name: "ops",
					input: {},
				},
			}),
		}

		const handler = createCheckfuMcpHandler({
			turn: sampleTurn,
			tools,
			waitOrchestrator: orchestrator,
			signal: new AbortController().signal,
			authorize: () => true,
			active: () => true,
		})

		// Cold path: warm window expires before answer, returns deferred wait metadata.
		const deferredRes = await mcpPost(handler, {
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: {
				name: "deploy",
				arguments: {},
				_meta: { "claudecode/toolUseId": "tu_1_cold" },
			},
		})
		const deferredJson = (await deferredRes.json()) as {
			result: { content: Array<{ text: string }>; _meta?: Schema.JsonObject }
		}
		expect(paused).toEqual(["tu_1_cold"])
		expect(deferredJson.result._meta?.[CHECKFU_MCP_DEFERRED_META]).toBe(true)
		expect(JSON.parse(deferredJson.result.content[0]?.text ?? "{}")).toMatchObject({
			checkfu_deferred_wait: true,
			tool_use_id: "tu_1_cold",
		})
	})
})
