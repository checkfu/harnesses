import { getCurrentTools } from "@earendil-works/pi-ai"
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it, vi } from "vitest"
import { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import { actionsExtension } from "../src/Pi/PiActions.ts"
import {
	abortPiDurableTurn,
	answerPiDurableCall,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import type { BuiltinTools } from "../src/Protocol/BuiltinTools.ts"
import {
	BUILTIN_TOOL_NAMES,
	BUILTIN_TOOL_SERVER,
	builtinToolOf,
} from "../src/Protocol/BuiltinTools.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"

const request = {
	operationId: "turn:1",
	unpublishedOperationIds: [],
	turn: 1,
	provider: "openai" as const,
	modelId: "gpt-4o-mini",
	system: null,
	text: "Use the tools.",
}

const textOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>) =>
	content.map((part) => part.text ?? "").join("")

const fixtureTools = (names: ReadonlyArray<string>) => {
	const execute = vi.fn(async (_args: unknown, api: { readonly callId: string }) => ({
		output: [{ type: "text" as const, text: `ran ${api.callId}` }],
	}))
	return {
		execute,
		extension: {
			name: "checkfu.workspace",
			tools: names.map((name) => ({
				name,
				description: `The ${name} fixture.`,
				parameters: { type: "object" as const, properties: {} },
				replay: "safe" as const,
				execute,
			})),
		},
	}
}

describe("the built-in tool configuration", () => {
	const decode = Schema.decodeUnknownSync(HarnessTurnRequest)

	it("is optional on a turn request", () => {
		expect(decode(request)).not.toHaveProperty("builtins")
	})

	it("accepts known names and rejects unknown ones", () => {
		expect(
			decode({
				...request,
				builtins: {
					default: { enabled: true, policy: "always_allow" },
					tools: { bash: { enabled: false }, write: { policy: "always_ask" } },
				},
			}).builtins,
		).toEqual({
			default: { enabled: true, policy: "always_allow" },
			tools: { bash: { enabled: false }, write: { policy: "always_ask" } },
		})
		expect(() =>
			decode({ ...request, builtins: { tools: { shell: { enabled: false } } } }),
		).toThrow(/Unknown built-in tools: shell/u)
		expect(() => decode({ ...request, builtins: { default: { policy: "sometimes" } } })).toThrow()
	})

	it("names Pi's code mode tool", () => {
		expect(BUILTIN_TOOL_NAMES).toContain(CODEMODE_TOOL_NAME)
	})
})

describe("built-in tools offered to the model", () => {
	const offered = async (builtins?: BuiltinTools) => {
		const { extension } = fixtureTools(["read", "bash", "write"])
		const registry = createCheckfuRegistry()
		registry.install(extension)
		const seen: Array<ReadonlyArray<string>> = []
		const models = makeScriptedPiModels(async (model, context) => {
			seen.push(getCurrentTools(context.messages).map(({ name }) => name))
			return makeAssistantReply(model, null, "done", 1, 1)
		})
		const backend = await createInMemoryPiDurableBackend(models, undefined, registry)
		try {
			expect(
				await Effect.runPromise(
					runPiDurableTurn(backend, {
						...request,
						...(builtins === undefined ? {} : { builtins }),
					}),
				),
			).toMatchObject({ ok: true })
			return seen
		} finally {
			await backend.close()
		}
	}

	it("offers every built-in when no configuration is sent", async () => {
		expect(await offered()).toEqual([["read", "bash", "write"]])
	})

	it("leaves a disabled built-in out", async () => {
		expect(await offered({ tools: { bash: { enabled: false } } })).toEqual([["read", "write"]])
	})

	it("lets a named tool re-enable what the default disables", async () => {
		expect(
			await offered({ default: { enabled: false }, tools: { read: { enabled: true } } }),
		).toEqual([["read"]])
	})
})

describe("a built-in that always asks", () => {
	const builtins: BuiltinTools = { tools: { write: { policy: "always_ask" } } }
	const open = async () => {
		const { execute, extension } = fixtureTools(["read", "write"])
		const registry = createCheckfuRegistry()
		registry.install(extension)
		const toolOf = (name: string) => builtinToolOf(builtins, name)
		registry.install(actionsExtension(toolOf))
		const models = makeScriptedPiModels(async (model, context) => {
			const last = context.messages.at(-1)
			if (last?.role === "toolResult") {
				return makeAssistantReply(model, null, `saw ${textOf(last.content)}`, 1, 1)
			}
			return {
				...makeAssistantReply(model, null, "", 1, 1),
				content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: "/a" } }],
				stopReason: "toolUse",
			}
		})
		const backend = await createInMemoryPiDurableBackend(models, undefined, registry, undefined, {
			mcpToolOf: toolOf,
		})
		return { backend, execute }
	}

	const park = async (backend: Awaited<ReturnType<typeof open>>["backend"]) => {
		const outcome = await Effect.runPromise(runPiDurableTurn(backend, { ...request, builtins }))
		expect(outcome).toMatchObject({
			ok: "paused",
			calls: [
				{
					awaits: "confirmation",
					name: "write",
					mcp_server_name: BUILTIN_TOOL_SERVER,
					input: { path: "/a" },
				},
			],
		})
		return outcome.ok === "paused" ? outcome.calls[0]!.tool_use_id : ""
	}

	it("parks for confirmation and runs once allowed", async () => {
		const { backend, execute } = await open()
		try {
			const id = await park(backend)
			expect(execute).not.toHaveBeenCalled()
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, id, { type: "confirmation", allow: true, deny_message: "" }),
				),
			).toBe("delivered")
			expect(await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))).toMatchObject({
				ok: true,
				reply: { text: "saw ran w1" },
				tool_events: [{ type: "tool_result", tool_use_id: id, is_error: false, mcp: true }],
			})
			expect(execute).toHaveBeenCalledTimes(1)
		} finally {
			await backend.close()
		}
	})

	it("returns the refusal to the model when denied", async () => {
		const { backend, execute } = await open()
		try {
			const id = await park(backend)
			expect(
				await Effect.runPromise(
					answerPiDurableCall(backend, id, {
						type: "confirmation",
						allow: false,
						deny_message: "not today",
					}),
				),
			).toBe("delivered")
			expect(await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))).toMatchObject({
				ok: true,
				reply: { text: expect.stringContaining("The user denied this call: not today") },
				tool_events: [{ type: "tool_result", tool_use_id: id, is_error: true, mcp: true }],
			})
			expect(execute).not.toHaveBeenCalled()
		} finally {
			await backend.close()
		}
	})

	it("does not gate built-ins that are allowed or unconfigured", () => {
		expect(builtinToolOf(builtins, "read")).toBeUndefined()
		expect(builtinToolOf(undefined, "write")).toBeUndefined()
		expect(builtinToolOf(builtins, "mcp__docs__write")).toBeUndefined()
		expect(builtinToolOf({ default: { policy: "always_ask" } }, "bash")).toEqual({
			server: BUILTIN_TOOL_SERVER,
			tool: "bash",
			permission: "ask",
		})
	})
})

describe("built-in configuration across turns", () => {
	const session = async (call: (turn: number) => string) => {
		const { execute, extension } = fixtureTools(["read", "bash", "write"])
		const registry = createCheckfuRegistry()
		registry.install(extension)
		let current: BuiltinTools | undefined
		const toolOf = (name: string) => builtinToolOf(current, name)
		registry.install(actionsExtension(toolOf))
		const seen: Array<ReadonlyArray<string>> = []
		let turn = 0
		const models = makeScriptedPiModels(async (model, context) => {
			seen.push(getCurrentTools(context.messages).map(({ name }) => name))
			return context.messages.at(-1)?.role === "toolResult"
				? makeAssistantReply(model, null, "done", 1, 1)
				: {
						...makeAssistantReply(model, null, "", 1, 1),
						content: [{ type: "toolCall", id: `c${turn}`, name: call(turn), arguments: {} }],
						stopReason: "toolUse",
					}
		})
		const backend = await createInMemoryPiDurableBackend(models, undefined, registry, undefined, {
			mcpToolOf: toolOf,
			publishMcp: async (published) => {
				current = published.builtins
				return false
			},
		})
		const run = (next: number, builtins?: BuiltinTools) => {
			turn = next
			return Effect.runPromise(
				runPiDurableTurn(backend, {
					...request,
					turn: next,
					operationId: `turn:${next}`,
					...(builtins === undefined ? {} : { builtins }),
				}),
			)
		}
		return { backend, execute, seen, run }
	}

	it("offers a tool disabled last turn again when a turn omits the configuration", async () => {
		const { backend, execute, seen, run } = await session(() => "read")
		try {
			expect(await run(1, { tools: { bash: { enabled: false } } })).toMatchObject({ ok: true })
			expect(await run(2)).toMatchObject({ ok: true })
			expect(seen).toEqual([
				["read", "write"],
				["read", "write"],
				["read", "bash", "write"],
				["read", "bash", "write"],
			])
			expect(execute).toHaveBeenCalledTimes(2)
		} finally {
			await backend.close()
		}
	})

	it("replaces the approval rules with the next turn's configuration", async () => {
		const { backend, execute, seen, run } = await session(() => "write")
		try {
			expect(await run(1, { tools: { write: { policy: "always_ask" } } })).toMatchObject({
				ok: "paused",
				calls: [{ name: "write", mcp_server_name: BUILTIN_TOOL_SERVER }],
			})
			await Effect.runPromise(abortPiDurableTurn(backend, "turn:1"))
			expect(await run(2, { tools: { bash: { enabled: false } } })).toMatchObject({
				ok: true,
				reply: { text: "done" },
			})
			expect(seen.at(-1)).toEqual(["read", "write"])
			expect(execute).toHaveBeenCalledTimes(1)
		} finally {
			await backend.close()
		}
	})
})
