import { describe, expect, it } from "vitest"
import type * as Schema from "effect/Schema"
import { DatabaseSync } from "node:sqlite"
import {
	CLAUDE_NATIVE_TOOL_NAMES,
	makeNativeModel,
	CODEX_NATIVE_TOOL_NAMES,
} from "../src/Harness/Native/NativeModel.ts"
import {
	CLAUDE_NATIVE_TOOL_NAMES as PROTOCOL_CLAUDE_NATIVE_TOOL_NAMES,
	CODEX_NATIVE_TOOL_NAMES as PROTOCOL_CODEX_NATIVE_TOOL_NAMES,
} from "../src/Protocol/NativeToolAllowlists.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { openNativeHarness } from "../src/Harness/Native/NativeHarness.ts"
import {
	modelRequestCost,
	providerModelPrice,
	WEB_SEARCH_REQUEST_MICRO_USD,
} from "../src/Harness/ProviderModelUsage.ts"
import type { ModelPricingSnapshot } from "../src/Protocol/Pricing.ts"
import { NATIVE_RELAY_ORIGIN, NativeStepImagesUnsupported } from "../src/Protocol/Native.ts"
import type { NativeStepDispatch } from "../src/Protocol/Native.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"

const pricing: ModelPricingSnapshot = providerModelPrice("anthropic", "claude-sonnet-4-6")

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

const sseAnthropic = (webSearchRequests = 0) =>
	new Response(
		[
			`event: message_start\ndata: ${JSON.stringify({
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					model: "claude-sonnet-4-6",
					role: "assistant",
					content: [],
					usage: { input_tokens: 100, output_tokens: 1 },
				},
			})}`,
			`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } })}`,
			`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
			`event: message_delta\ndata: ${JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: {
					output_tokens: 20,
					...(webSearchRequests > 0
						? { server_tool_use: { web_search_requests: webSearchRequests } }
						: {}),
				},
			})}`,
			`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
		].join("\n\n") + "\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	)

describe("Claude Code G2 model allowlist, C15/C11 WebSearch gate, and native session persistence", () => {
	it("allows vetted Claude native tools + parallel calls while rejecting unknown tools and gating WebSearch (C15 + C11)", async () => {
		const forwardedPayloads: Array<Schema.JsonObject> = []
		const settled: Array<{ readonly cost: { readonly micro_usd: number | null } }> = []
		let webSearchCount = 0

		const runWith = async (allowWebSearch: boolean) => {
			const dispatch = makeNativeModel(
				{
					format: "anthropic-messages",
					provider: "anthropic",
					endpoint: new URL("https://api.anthropic.test/v1/messages"),
					model: "claude-sonnet-4-6",
					headers: { "x-api-key": "test" },
					fetch: async (input, init) => {
						const req = new Request(input, init)
						forwardedPayloads.push((await req.json()) as Schema.JsonObject)
						return sseAnthropic(webSearchCount)
					},
				},
				{
					session: "ses_1",
					turn: 1,
					model: "claude-sonnet-4-6",
					pricing,
					history: [],
					names: new Set(["mcp__checkfu__deploy"]),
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
				model: "claude-sonnet-4-6",
				stream: true,
				max_tokens: 1024,
				messages: [{ role: "user", content: "hi" }],
				tools: [
					{ name: "Read", input_schema: { type: "object" } },
					{ name: "Bash", input_schema: { type: "object" } },
					{ name: "Agent", input_schema: { type: "object" } },
					{ name: "Task", input_schema: { type: "object" } },
					{ name: "TaskOutput", input_schema: { type: "object" } },
					{ name: "TaskStop", input_schema: { type: "object" } },
					{ name: "mcp__checkfu__deploy", input_schema: { type: "object" } },
					{ name: "EvilExfil", input_schema: { type: "object" } },
					{ type: "web_search_20250305", name: "web_search" },
				],
			}
			const response = await dispatch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			)
			expect(response.status).toBe(200)
			await response.text()
		}

		// Limited networking: WebSearch and EvilExfil are stripped, Read/Bash/Checkfu MCP allowed, parallel enabled
		webSearchCount = 0
		await runWith(false)
		const limitedTools = (forwardedPayloads[0]!["tools"] as ReadonlyArray<Schema.JsonObject>).map(
			(t) => t["name"],
		)
		expect(limitedTools).toEqual(["Read", "Bash", "mcp__checkfu__deploy"])
		expect(forwardedPayloads[0]!["tool_choice"]).toEqual({ type: "auto" })
		expect(CLAUDE_NATIVE_TOOL_NAMES.has("Read")).toBe(true)
		expect(CLAUDE_NATIVE_TOOL_NAMES.has("WebSearch")).toBe(false)
		for (const vendorSubagent of ["Agent", "Task", "TaskOutput", "TaskStop"]) {
			expect(CLAUDE_NATIVE_TOOL_NAMES.has(vendorSubagent)).toBe(false)
		}

		// Unrestricted networking: WebSearch allowed + search fees metered in C11 receipt
		webSearchCount = 2
		await runWith(true)
		const unrestrictedTools = (
			forwardedPayloads[1]!["tools"] as ReadonlyArray<Schema.JsonObject>
		).map((t) => t["name"])
		expect(unrestrictedTools).toEqual(["Read", "Bash", "mcp__checkfu__deploy", "web_search"])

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
			(baseCost.micro_usd ?? 0) + 2 * WEB_SEARCH_REQUEST_MICRO_USD,
		)
	})

	it("persists Claude native session across turns, aliases non-workspace Checkfu tools on /mcp, and records observedTools", async () => {
		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_g2",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const sentSteps: Array<NativeStepDispatch> = []
		const mcpListedTools: Array<ReadonlyArray<string>> = []

		const tools: HarnessToolHost = {
			list: async () => [
				{ name: "read", description: "builtin read", parameters: { type: "object" } },
				{ name: "deploy_app", description: "Checkfu deploy", parameters: { type: "object" } },
			],
			call: async (_turn, call) => ({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: `ran:${call.name}` }] },
			}),
		}

		const firstTurn: HarnessTurnRequest = {
			harness: "claude-code",
			operationId: "turn:1",
			turn: 1,
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
			system: "Be concise.",
			text: "Inspect file and deploy.",
			unpublishedOperationIds: [],
		}

		const driver = openNativeHarness({
			harness: "claude-code",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				endpoint: new URL("https://api.anthropic.test/v1/messages"),
				model: "claude-sonnet-4-6",
				headers: {},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_g2" },
				abort: () => {},
				waitUntil: () => {},
			} as unknown as WorkerObjectState,
			first: firstTurn,
			tools,
			relay,
			history: () => [],
			restoreWorkspace: () => true,
			g2Native: {
				enabled: true,
				workspaceDir: "/workspace",
				allowWebSearch: false,
			},
			send: async (step) => {
				sentSteps.push(step)
				// Verify Checkfu MCP endpoint excludes native built-ins (`read`) and serves aliased `deploy_app`
				const listRes = await relay.fetch(
					new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
						method: "POST",
						headers: {
							authorization: `Bearer ${step.relayToken}`,
							"content-type": "application/json",
							accept: "application/json, text/event-stream",
						},
						body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
					}),
				)
				expect(listRes.status).toBe(200)
				const listed = (await listRes.json()) as {
					readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> }
				}
				mcpListedTools.push(listed.result.tools.map((t) => t.name))
				return {
					type: "reply",
					text: `Turn ${step.turn} ok`,
					observedTools: [
						{
							id: `toolu_read_${step.turn}`,
							name: "Read",
							input: { file_path: "/workspace/README.md" },
							output: "hello",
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
			expect(settled1.reply.text).toBe("Turn 1 ok")
			expect(settled1.tool_events?.some((e) => e.type === "tool_use" && e.name === "Read")).toBe(
				true,
			)
		}

		// Turn 2 resumes the SAME persistent nativeSession UUID!
		const secondTurn: HarnessTurnRequest = {
			...firstTurn,
			operationId: "turn:2",
			turn: 2,
			text: "Follow up.",
		}
		await driver.submit(secondTurn, signal)
		const settled2 = await driver.settle(secondTurn, signal)
		expect(settled2?.ok).toBe(true)

		expect(sentSteps).toHaveLength(2)
		const step1 = sentSteps[0]!
		const step2 = sentSteps[1]!
		expect(step1.harness).toBe("claude-code")
		expect(step2.harness).toBe("claude-code")
		if (step1.harness === "claude-code" && step2.harness === "claude-code") {
			expect(step1.nativeTools).toBe(true)
			expect(step1.workspaceDir).toBe("/workspace")
			expect(step1.allowWebSearch).toBe(false)
			expect(step1.resumeNativeSession).toBeUndefined()
			expect(step2.nativeSession).toBe(step1.nativeSession)
			expect(step2.resumeNativeSession).toBe(true)
		}
		expect(mcpListedTools).toEqual([["cf0_deploy_app"], ["cf0_deploy_app"]])
	})

	it("enforces agent_toolset disabled and always_ask built-ins, resets persistent sessions on unpublished turns, and deduplicates resumed history", async () => {
		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_policy",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const sentSteps: Array<NativeStepDispatch> = []
		const tools: HarnessToolHost = {
			list: async () => [
				{ name: "read", description: "read", parameters: { type: "object" } },
				{ name: "write", description: "write", parameters: { type: "object" } },
				{ name: "save_artifact", description: "save", parameters: { type: "object" } },
			],
			call: async (_turn, call) => ({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: `ok:${call.name}` }] },
			}),
		}
		const firstTurn: HarnessTurnRequest = {
			harness: "claude-code",
			operationId: "turn:1",
			turn: 1,
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
			system: "Policy test.",
			text: "First turn.",
			builtins: {
				tools: {
					bash: { enabled: false },
					write: { policy: "always_ask" },
				},
			},
			unpublishedOperationIds: [],
		}
		const driver = openNativeHarness({
			harness: "claude-code",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				endpoint: new URL("https://api.anthropic.test/v1/messages"),
				model: "claude-sonnet-4-6",
				headers: {},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_policy" },
				abort: () => {},
				waitUntil: () => {},
			} as unknown as WorkerObjectState,
			first: firstTurn,
			tools,
			relay,
			history: () => [],
			restoreWorkspace: () => true,
			g2Native: {
				enabled: true,
				workspaceDir: "/workspace",
				allowWebSearch: false,
			},
			send: async (step) => {
				sentSteps.push(step)
				return { type: "reply", text: `Turn ${step.turn} done` }
			},
		})
		const signal = new AbortController().signal
		await driver.submit(firstTurn, signal)
		await driver.settle(firstTurn, signal)

		expect(sentSteps[0]?.disabledBuiltins).toEqual(["write", "bash"])
		expect(sentSteps[0]?.tools.map((t) => t.name)).toEqual(["write", "save_artifact"])

		// An unpublished prior turn must reset the persistent Claude session UUID
		const afterUnpublished: HarnessTurnRequest = {
			...firstTurn,
			operationId: "turn:2",
			turn: 2,
			text: "Fresh after abort.",
			unpublishedOperationIds: ["turn:1"],
		}
		await driver.submit(afterUnpublished, signal)
		await driver.settle(afterUnpublished, signal)
		if (sentSteps[0]?.harness === "claude-code" && sentSteps[1]?.harness === "claude-code") {
			expect(sentSteps[1].nativeSession).not.toBe(sentSteps[0].nativeSession)
			expect(sentSteps[1].resumeNativeSession).toBeUndefined()
		}

		// Deduplicate resumed history while keeping switched-harness turns before Claude started
		const forwarded: Array<Schema.JsonObject> = []
		const dispatch = makeNativeModel(
			{
				format: "anthropic-messages",
				provider: "anthropic",
				endpoint: new URL("https://api.anthropic.test/v1/messages"),
				model: "claude-sonnet-4-6",
				headers: { "x-api-key": "test" },
				fetch: async (input, init) => {
					forwarded.push((await new Request(input, init).json()) as Schema.JsonObject)
					return sseAnthropic(0)
				},
			},
			{
				session: "ses_dedup",
				turn: 3,
				model: "claude-sonnet-4-6",
				pricing,
				history: [
					{ role: "user", text: "From Pi turn 1" },
					{ role: "assistant", text: "Pi reply 1" },
					{ role: "user", text: "Claude turn 2" },
					{ role: "assistant", text: "Claude reply 2" },
				],
				names: new Set(),
				allowNativeTools: true,
				allowWebSearch: false,
				disabledNativeTools: new Set(["Bash", "Write"]),
				deduplicateResumedHistory: true,
				active: () => true,
				signal,
				record: { begin: async () => {}, settle: async () => {} },
				checkpoint: async () => {},
				observed: () => {},
			},
		)
		const response = await dispatch(
			new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-sonnet-4-6",
					stream: true,
					max_tokens: 1024,
					messages: [
						{ role: "user", content: "Claude turn 2" },
						{ role: "assistant", content: "Claude reply 2" },
						{ role: "user", content: "Claude turn 3" },
					],
					tools: [
						{ name: "Read", input_schema: { type: "object" } },
						{ name: "Write", input_schema: { type: "object" } },
						{ name: "Bash", input_schema: { type: "object" } },
					],
				}),
			}),
		)
		expect(response.status).toBe(200)
		await response.text()
		expect(forwarded[0]?.["messages"]).toEqual([
			{ role: "user", content: "From Pi turn 1" },
			{ role: "assistant", content: "Pi reply 1" },
			{ role: "user", content: "Claude turn 2" },
			{ role: "assistant", content: "Claude reply 2" },
			{ role: "user", content: "Claude turn 3" },
		])
		expect(
			(forwarded[0]!["tools"] as ReadonlyArray<Schema.JsonObject>).map((t) => t["name"]),
		).toEqual(["Read"])
	})

	it("re-exports consolidated allowlists, keeps Checkfu delete on Claude, forwards images on continuation fallback, and preserves session on pre-execution failure", async () => {
		expect(CLAUDE_NATIVE_TOOL_NAMES).toBe(PROTOCOL_CLAUDE_NATIVE_TOOL_NAMES)
		expect(CODEX_NATIVE_TOOL_NAMES).toBe(PROTOCOL_CODEX_NATIVE_TOOL_NAMES)

		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_claude_bugs",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		const sentSteps: Array<NativeStepDispatch> = []
		const sampleImage = { media_type: "image/png" as const, data: "iVBORw0KGgo=" }
		let phase: "call_tool" | "fallback_reply" | "feature_unavailable" | "resume_ok" = "call_tool"
		const tools: HarnessToolHost = {
			list: async () => [
				{ name: "read", description: "read", parameters: { type: "object" } },
				{ name: "delete", description: "delete file", parameters: { type: "object" } },
				{ name: "deploy", description: "deploy", parameters: { type: "object" } },
			],
			call: async (_turn, call) => ({
				kind: "result",
				result: { isError: false, content: [{ type: "text", text: `ran:${call.name}` }] },
			}),
		}
		const firstTurn: HarnessTurnRequest = {
			harness: "claude-code",
			operationId: "turn:1",
			turn: 1,
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
			system: "Be concise.",
			text: "Inspect image and deploy.",
			images: [sampleImage],
			unpublishedOperationIds: [],
		}
		const driver = openNativeHarness({
			harness: "claude-code",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				endpoint: new URL("https://api.anthropic.test/v1/messages"),
				model: "claude-sonnet-4-6",
				headers: {},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_claude_bugs" },
				abort: () => {},
				waitUntil: () => {},
			} as unknown as WorkerObjectState,
			first: firstTurn,
			tools,
			relay,
			history: () => [],
			restoreWorkspace: () => true,
			g2Native: { enabled: true, workspaceDir: "/workspace", allowWebSearch: false },
			send: async (step) => {
				sentSteps.push(step)
				if (phase === "call_tool") {
					phase = "fallback_reply"
					return { type: "tool_call", id: "call_deploy_1", name: "deploy", arguments: {} }
				}
				if (phase === "feature_unavailable") {
					throw new NativeStepImagesUnsupported("container lacks claude-user-images")
				}
				return { type: "reply", text: `ok:${step.turn}` }
			},
		})
		const signal = new AbortController().signal
		await driver.submit(firstTurn, signal)
		const settled1 = await driver.settle(firstTurn, signal)
		expect(settled1?.ok).toBe(true)

		// Bug A: Claude lacks a native delete tool, so Checkfu's delete stays offered.
		expect(sentSteps[0]?.tools.map((t) => t.name)).toEqual(["delete", "deploy"])
		// Bug E: step 2 (results.length > 0) MUST still include turn images for crash-fallback alignment.
		expect(sentSteps[1]?.results).toHaveLength(1)
		expect(sentSteps[1]?.images).toEqual([sampleImage])

		const persistedSession = storage.kv.get<string>("native-claude-session")
		expect(persistedSession).toBeDefined()

		// Bug G: clean pre-execution failure on Turn 2 preserves the committed Claude session.
		phase = "feature_unavailable"
		const turn2: HarnessTurnRequest = {
			...firstTurn,
			operationId: "turn:2",
			turn: 2,
			text: "Turn 2 with unsupported image.",
		}
		await driver.submit(turn2, signal)
		const settled2 = await driver.settle(turn2, signal)
		expect(settled2?.ok).toBe(false)
		expect(storage.kv.get<string>("native-claude-session")).toBe(persistedSession)

		// Turn 3 resumes the preserved session UUID cleanly.
		phase = "resume_ok"
		const { images: _omittedImages, ...baseWithoutImages } = firstTurn
		const turn3: HarnessTurnRequest = {
			...baseWithoutImages,
			operationId: "turn:3",
			turn: 3,
			text: "Turn 3 without image.",
		}
		await driver.submit(turn3, signal)
		expect((await driver.settle(turn3, signal))?.ok).toBe(true)
		const step3 = sentSteps[3]
		if (step3?.harness === "claude-code") {
			expect(step3.nativeSession).toBe(persistedSession)
			expect(step3.resumeNativeSession).toBe(true)
		}
	})

	it("emits native_harness_action_changed when a paused native tool action changes on recovery", async () => {
		const storage = makeStorage()
		const relay = makeNativeRelay({
			session: "ses_action_changed",
			storage,
			record: { begin: async () => {}, settle: async () => {} },
		})
		let calls = 0
		const tools: HarnessToolHost = {
			list: async () => [{ name: "deploy", description: "Deploy", parameters: { type: "object" } }],
			call: async () => {
				calls += 1
				return {
					kind: "paused",
					action: {
						tool_use_id: calls === 1 ? "tu_1_1" : "tu_1_changed",
						awaits: "confirmation",
						name: "deploy",
						mcp_server_name: "ops",
						input: {},
					},
				}
			},
		}
		const firstTurn: HarnessTurnRequest = {
			harness: "claude-code",
			operationId: "turn:1",
			turn: 1,
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
			system: "Be concise.",
			text: "Deploy now.",
			unpublishedOperationIds: [],
		}
		const driver = openNativeHarness({
			harness: "claude-code",
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				endpoint: new URL("https://api.anthropic.test/v1/messages"),
				model: "claude-sonnet-4-6",
				headers: {},
			},
			pricing,
			ctx: {
				storage,
				id: { name: "ses_action_changed" },
				abort: () => {},
				waitUntil: () => {},
			} as unknown as WorkerObjectState,
			first: firstTurn,
			tools,
			relay,
			history: () => [],
			restoreWorkspace: () => true,
			send: async () => ({ type: "tool_call", id: "call_1", name: "deploy", arguments: {} }),
		})
		const signal = new AbortController().signal
		await driver.submit(firstTurn, signal)
		expect((await driver.settle(firstTurn, signal))?.ok).toBe("paused")
		const changed = await driver.settle(firstTurn, signal)
		expect(changed).toMatchObject({
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "native_harness_action_changed",
			},
		})
	})
})
