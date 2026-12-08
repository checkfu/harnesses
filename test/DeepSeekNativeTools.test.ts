import { describe, expect, it } from "vitest"
import { openDeepSeek } from "../src/Harness/DeepSeek/DeepSeek.ts"
import { makeDeepSeekReceipts } from "../src/Harness/DeepSeek/RequestUsage.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import type { HarnessWorkspaceNativeFs } from "../src/Workspace/Host.ts"

const encoder = new TextEncoder()

const createMemoryStorage = () => {
	const rows = new Map<string, unknown>()
	return {
		kv: {
			get: <Value>(key: string) => rows.get(key) as Value | undefined,
			put: (key: string, value: unknown) => {
				rows.set(key, structuredClone(value))
			},
			delete: (key: string) => rows.delete(key),
		},
		list: async <Value>({ prefix }: { prefix?: string } = {}) =>
			new Map(
				Array.from(rows)
					.filter(([key]) => prefix === undefined || key.startsWith(prefix))
					.map(([key, value]) => [key, structuredClone(value) as Value]),
			),
		sync: async () => {},
		transactionSync: <T>(transaction: () => T) => transaction(),
		setAlarm: async () => {},
	}
}

const createMemoryFs = (initial: Record<string, string>): HarnessWorkspaceNativeFs => {
	const files = new Map<string, Uint8Array>()
	for (const [path, text] of Object.entries(initial)) {
		files.set(path, encoder.encode(text))
	}
	const isDir = (path: string) =>
		path === "/" || path === "/workspace" || [...files.keys()].some((k) => k.startsWith(`${path}/`))
	return {
		root: "/workspace",
		stat: async (path) => {
			const data = files.get(path)
			if (data !== undefined)
				return { type: "file", size: data.byteLength, version: `v:${data.byteLength}` }
			return isDir(path) ? { type: "directory", version: "dir" } : undefined
		},
		readBytes: async (path) => {
			const data = files.get(path)
			if (data === undefined) throw new Error(`ENOENT: ${path}`)
			return data
		},
		writeBytes: async (path, bytes) => {
			files.set(path, new Uint8Array(bytes))
		},
		deleteFile: async (path) => {
			files.delete(path)
		},
		listDir: async (dir) => {
			const prefix = dir === "/" ? "/" : `${dir}/`
			const seen = new Map<string, { name: string; type: "file" | "directory"; size?: number }>()
			for (const [key, data] of files) {
				if (!key.startsWith(prefix)) continue
				const rest = key.slice(prefix.length)
				const slash = rest.indexOf("/")
				if (slash === -1) {
					seen.set(rest, { name: rest, type: "file", size: data.byteLength })
				} else {
					const name = rest.slice(0, slash)
					if (!seen.has(name)) seen.set(name, { name, type: "directory" })
				}
			}
			return [...seen.values()]
		},
	}
}

const sseResponse = (chunks: ReadonlyArray<string>) =>
	new Response(chunks.join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	})

const toolCallTurn = (
	calls: ReadonlyArray<{ id: string; name: string; input: Record<string, unknown> }>,
) =>
	sseResponse([
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "deepseek-chat",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		})}\n\n`,
		...calls.flatMap((call, index) => [
			`event: content_block_start\ndata: ${JSON.stringify({
				type: "content_block_start",
				index,
				content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
			})}\n\n`,
			`event: content_block_delta\ndata: ${JSON.stringify({
				type: "content_block_delta",
				index,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
			})}\n\n`,
			`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index })}\n\n`,
		]),
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "tool_use", stop_sequence: null },
			usage: { output_tokens: 12 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	])

const textTurn = (text: string) =>
	sseResponse([
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_final",
				type: "message",
				role: "assistant",
				model: "deepseek-chat",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 15, output_tokens: 0 },
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 6 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	])

describe("DeepSeek harness adapter with native tools", () => {
	it("runs native workspace tools alongside Checkfu tools and emits observed tool_events", async () => {
		const storage = createMemoryStorage()
		const fs = createMemoryFs({ "/workspace/readme.txt": "hello from deepseek native" })
		const shellCommands: Array<string> = []
		const checkfuCalls: Array<string> = []
		const advertised: Array<ReadonlyArray<string>> = []

		let step = 0
		const modelFetch: typeof fetch = async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				tools?: ReadonlyArray<{ name: string }>
			}
			if (body.tools !== undefined) {
				advertised.push(body.tools.map((t) => t.name).sort())
			}
			step += 1
			if (step === 1) {
				return toolCallTurn([
					{ id: "c_read", name: "read", input: { file_path: "/workspace/readme.txt" } },
					{
						id: "c_bash",
						name: "bash",
						input: { description: "Print status", command: "echo ready" },
					},
					{ id: "c_art", name: "save_artifact", input: { name: "out.txt" } },
				])
			}
			return textTurn("Native DeepSeek complete.")
		}

		const first: HarnessTurnRequest = {
			harness: "deepseek",
			operationId: "turn:1",
			turn: 1,
			provider: "deepseek",
			modelId: "deepseek-chat",
			system: "Be concise.",
			text: "Read file, run command, save artifact.",
			unpublishedOperationIds: [],
		}

		const receipts = makeDeepSeekReceipts(storage, {
			begin: async () => {},
			settle: async () => {},
		})

		const driver = await openDeepSeek({
			ctx: { storage },
			first,
			native: {
				cwd: "/workspace",
				fs,
				shell: {
					exec: async ({ command }) => {
						shellCommands.push(command)
						return { exitCode: 0, stdout: "ready\n", stderr: "" }
					},
				},
			},
			tools: {
				list: async () => [
					// Legacy workspace tool should be filtered out when native seams are active.
					{
						name: "read",
						description: "legacy read",
						parameters: { type: "object", properties: {} },
					},
					{
						name: "save_artifact",
						description: "Save a durable artifact.",
						parameters: {
							type: "object",
							properties: { name: { type: "string" } },
							required: ["name"],
						},
					},
				],
				call: async (_request, call) => {
					checkfuCalls.push(call.name)
					return {
						kind: "result",
						result: { isError: false, content: [{ type: "text", text: "artifact-saved" }] },
					}
				},
			},
			recoverTool: async () => undefined,
			toolLimitReached: () => false,
			apiKey: "sk-test",
			baseUrl: "https://api.deepseek.test",
			modelFetch,
			usage: { session: "ses_1", receipts },
		})

		const controller = new AbortController()
		await driver.submit(first, controller.signal)
		const settled = await driver.settle(first, controller.signal)

		expect(settled?.ok).toBe(true)
		if (settled?.ok === true) {
			expect(settled.reply.text).toBe("Native DeepSeek complete.")
			const events = settled.tool_events ?? []
			expect(events.map((e) => `${e.type}:${e.tool_use_id}`)).toEqual([
				"tool_use:tu_1_100001",
				"tool_result:tu_1_100001",
				"tool_use:tu_1_100002",
				"tool_result:tu_1_100002",
			])
		}
		expect(shellCommands).toEqual(["echo ready"])
		expect(checkfuCalls).toEqual(["save_artifact"])
		expect(advertised[0]).toEqual(
			expect.arrayContaining([
				"read",
				"write",
				"edit",
				"apply_patch",
				"glob",
				"grep",
				"bash",
				"todo_write",
				"save_artifact",
			]),
		)
	})
})
