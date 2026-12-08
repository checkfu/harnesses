import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { DatabaseSync } from "node:sqlite"
import { CODEX_NATIVE_TOOL_NAMES, makeNativeModel } from "../src/Harness/Native/NativeModel.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import {
	modelRequestCost,
	providerModelPrice,
	WEB_SEARCH_REQUEST_MICRO_USD,
} from "../src/Harness/ProviderModelUsage.ts"
import { NATIVE_RELAY_ORIGIN } from "../src/Protocol/Native.ts"
import type { NativeStepDispatch } from "../src/Protocol/Native.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"

const pricing = providerModelPrice("openai", "gpt-5.4")

const makeStorage = () => {
	const db = new DatabaseSync(":memory:")
	const kv = new Map<string, unknown>()
	return {
		kv: {
			get: <A>(key: string) => kv.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				kv.set(key, structuredClone(value))
			},
			delete: (key: string) => kv.delete(key),
		},
		sql: {
			exec: (query: string, ...bindings: ReadonlyArray<unknown>) =>
				db.prepare(query).all(...(bindings as Array<string | number | null>)),
		},
		transactionSync: <A>(fn: () => A) => fn(),
		sync: async () => {},
		getAlarm: async () => null,
		setAlarm: async () => {},
		deleteAlarm: async () => {},
	} as unknown as WorkerObjectState["storage"]
}

const sseOpenAI = (webSearchCount = 0) => {
	const searchItems = Array.from({ length: webSearchCount }, (_, index) => ({
		id: `ws_${index + 1}`,
		type: "web_search_call",
		status: "completed",
	}))
	const completed = {
		type: "response.completed",
		response: {
			id: "resp_1",
			status: "completed",
			output: [
				...searchItems,
				{
					id: "msg_1",
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "codex ok" }],
				},
			],
			usage: {
				input_tokens: 100,
				output_tokens: 20,
				input_tokens_details: { cached_tokens: 0 },
			},
		},
	}
	return new Response(
		[
			...searchItems.map(
				(item) =>
					`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}`,
			),
			`event: response.completed\ndata: ${JSON.stringify(completed)}`,
		].join("\n\n") + "\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	)
}

describe("Codex G2 model allowlist, C15/C11 web_search gate, and persistent thread resume", () => {
	it("allows vetted Codex native tools while gating web_search and metering C11 search fees", async () => {
		const forwardedPayloads: Array<Schema.JsonObject> = []
		const settled: Array<{ readonly cost: { readonly micro_usd: number | null } }> = []
		let searches = 0

		const runWith = async (allowWebSearch: boolean) => {
			const dispatch = makeNativeModel(
				{
					format: "openai-responses",
					provider: "openai",
					endpoint: new URL("https://api.openai.test/v1/responses"),
					model: "gpt-5.4",
					headers: { authorization: "Bearer test" },
					fetch: async (input, init) => {
						const req = new Request(input, init)
						forwardedPayloads.push((await req.json()) as Schema.JsonObject)
						return sseOpenAI(searches)
					},
				},
				{
					session: "ses_codex_1",
					turn: 1,
					model: "gpt-5.4",
					pricing,
					history: [],
					names: new Set(["cf0_deploy"]),
					allowNativeTools: true,
					allowWebSearch,
					active: () => true,
					signal: new AbortController().signal,
					record: {
						begin: async () => {},
						settle: async (input) => {
							settled.push({ cost: input.cost })
						},
					},
					checkpoint: async () => {},
					observed: () => {},
				},
			)
			const body = {
				model: "gpt-5.4",
				stream: true,
				input: [{ role: "user", content: "check repo" }],
				tools: [
					{ type: "function", name: "shell", parameters: { type: "object" } },
					{ type: "apply_patch" },
					{ type: "function", name: "cf0_deploy", parameters: { type: "object" } },
					{ type: "function", name: "evil_tool", parameters: { type: "object" } },
					{ type: "web_search" },
				],
			}
			const res = await dispatch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/responses`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			)
			expect(res.status).toBe(200)
			await res.text()
		}

		// Limited networking: web_search and evil_tool stripped; shell, apply_patch, cf0_deploy allowed
		searches = 0
		await runWith(false)
		const limitedTools = forwardedPayloads[0]!["tools"] as ReadonlyArray<Schema.JsonObject>
		expect(limitedTools.map((t) => t["name"] ?? t["type"])).toEqual([
			"shell",
			"apply_patch",
			"cf0_deploy",
		])
		expect(forwardedPayloads[0]!["parallel_tool_calls"]).toBeUndefined()
		expect(CODEX_NATIVE_TOOL_NAMES.has("shell")).toBe(true)

		// Unrestricted networking: web_search allowed and search fees added to settled cost
		searches = 3
		await runWith(true)
		const unrestrictedTools = forwardedPayloads[1]!["tools"] as ReadonlyArray<Schema.JsonObject>
		expect(unrestrictedTools.map((t) => t["name"] ?? t["type"])).toEqual([
			"shell",
			"apply_patch",
			"cf0_deploy",
			"web_search",
		])

		const baseCost = modelRequestCost(pricing, {
			input_tokens: 100,
			output_tokens: 20,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_creation_5m_input_tokens: 0,
			cache_creation_1h_input_tokens: 0,
		})
		expect(settled[0]!.cost.micro_usd).toBe(baseCost.micro_usd)
		expect(settled[1]!.cost.micro_usd).toBe(
			(baseCost.micro_usd ?? 0) + 3 * WEB_SEARCH_REQUEST_MICRO_USD,
		)
	})

	it("persists Codex G2 threadId across turns and flushes observed native tool events", async () => {
		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_codex_g2",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const sentSteps: Array<NativeStepDispatch> = []
		const tools: HarnessToolHost = {
			list: async () => [{ name: "deploy", description: "Deploy", parameters: { type: "object" } }],
			call: async (_turn, call) => ({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: `ok:${call.name}` }] },
			}),
		}
		const firstTurn: HarnessTurnRequest = {
			harness: "codex",
			operationId: "turn:1",
			turn: 1,
			provider: "openai",
			modelId: "gpt-5.4",
			system: "Follow repo AGENTS.md.",
			text: "Run tests.",
			unpublishedOperationIds: [],
		}
		const driver = openNativeHarness({
			harness: "codex",
			binding: {
				format: "openai-responses",
				provider: "openai",
				endpoint: new URL("https://api.openai.test/v1/responses"),
				model: "gpt-5.4",
				headers: {},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_codex_g2" },
				abort: () => {},
				waitUntil: () => {},
			} as unknown as WorkerObjectState,
			first: firstTurn,
			tools,
			relay,
			history: () => [],
			restoreWorkspace: async () => true,
			g2Native: {
				enabled: true,
				workspaceDir: "/workspace",
				allowWebSearch: false,
			},
			send: async (step) => {
				sentSteps.push(step)
				return {
					type: "reply",
					text: `Codex turn ${step.turn} ok`,
					codexThreadId: "thr_persisted_123",
					observedTools: [
						{
							id: `cmd_${step.turn}`,
							name: "shell",
							input: { command: "ls -la", cwd: "/workspace" },
							output: "README.md\n",
							isError: false,
						},
					],
				}
			},
		})

		const signal = new AbortController().signal
		await driver.submit(firstTurn, signal)
		const settled1 = await driver.settle(firstTurn, signal)
		expect(settled1?.ok).toBe(true)
		if (settled1?.ok === true) {
			expect(settled1.tool_events?.some((e) => e.type === "tool_use" && e.name === "shell")).toBe(
				true,
			)
		}

		const secondTurn: HarnessTurnRequest = {
			...firstTurn,
			operationId: "turn:2",
			turn: 2,
			text: "Continue.",
		}
		await driver.submit(secondTurn, signal)
		await driver.settle(secondTurn, signal)

		expect(sentSteps).toHaveLength(2)
		const [step1, step2] = sentSteps
		if (step1?.harness === "codex" && step2?.harness === "codex") {
			expect(step1.nativeTools).toBe(true)
			expect(step1.workspaceDir).toBe("/workspace")
			expect(step1.allowWebSearch).toBe(false)
			expect(step1.codexThreadId).toBeUndefined()
			expect(step2.codexThreadId).toBe("thr_persisted_123")
		}
	})
})
