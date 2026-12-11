import type { Api, Model } from "@earendil-works/pi-ai"
import * as anthropicMessages from "@earendil-works/pi-ai/api/anthropic-messages"
import { createModels } from "@earendil-works/pi-ai/models"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PI_DEFAULT_MAX_OUTPUT_TOKENS, capOutputTokens } from "../src/Pi/PiContextBudget.ts"
import { createProviderModels } from "../src/Providers/Runtime.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"
import { startScriptedMessagesServer } from "./fixtures/ScriptedMessagesServer.ts"

type DropFirst<T extends ReadonlyArray<unknown>> = T extends readonly [unknown, ...infer Rest]
	? Rest
	: never

const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] }

const requestedMaxTokens = async (model: Model<Api>): Promise<number> => {
	let seen: number | undefined
	const models = capOutputTokens(
		makeScriptedPiModels(async (requested) => {
			seen = requested.maxTokens
			return makeAssistantReply(requested, null, "ok", 1, 1)
		}),
	)
	await models.completeSimple(model, context)
	if (seen === undefined) {
		throw new Error("The model was never asked.")
	}
	return seen
}

describe("Pi's default output cap", () => {
	it("asks a catalog model for at most the default output tokens", async () => {
		const model = createProviderModels({ env: {} }).getModel(
			"openrouter",
			"anthropic/claude-sonnet-5.5",
		)!
		expect(model.maxTokens).toBe(128_000)
		expect(await requestedMaxTokens(model)).toBe(PI_DEFAULT_MAX_OUTPUT_TOKENS)
		expect(PI_DEFAULT_MAX_OUTPUT_TOKENS).toBe(32_000)
	})

	it("keeps a smaller custom provider max_tokens", async () => {
		const model = createProviderModels({ env: {} }).getModel("openai", "gpt-4o-mini")!
		expect(await requestedMaxTokens({ ...model, maxTokens: 4096 })).toBe(4096)
	})

	describe("with Anthropic thinking", () => {
		let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>>
		beforeAll(async () => {
			provider = await startScriptedMessagesServer(() => ({ text: "ok" }))
		})
		afterAll(() => provider.close())

		const decodeBody = Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Struct({
					max_tokens: Schema.Finite,
					thinking: Schema.Struct({ type: Schema.String, budget_tokens: Schema.Finite }),
				}),
			),
		)

		it.each([
			["high", 128_000, PI_DEFAULT_MAX_OUTPUT_TOKENS],
			["high", 4096, 4096],
			["minimal", 4096, 4096],
		] as const)(
			"keeps the %s thinking budget below max_tokens for a %i-token model",
			async (reasoning, maxTokens, expected) => {
				const model: Model<"anthropic-messages"> = {
					id: "claude-sonnet-4-5",
					name: "Claude Sonnet 4.5",
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: provider.baseUrl,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens,
				}
				const before = provider.calls.length
				const anthropic = {
					...createModels(),
					streamSimple: (
						requested: Model<Api>,
						...rest: DropFirst<Parameters<typeof anthropicMessages.streamSimple>>
					) => anthropicMessages.streamSimple(requested as Model<"anthropic-messages">, ...rest),
				}
				const reply = await capOutputTokens(anthropic).completeSimple(model, context, {
					apiKey: "sk-ant-test",
					reasoning,
				})
				expect(reply.errorMessage).toBeUndefined()
				const body = decodeBody(provider.calls[before]!.body)
				expect(body.max_tokens).toBe(expected)
				expect(body.thinking.type).toBe("enabled")
				expect(body.thinking.budget_tokens).toBeGreaterThan(0)
				expect(body.thinking.budget_tokens).toBeLessThan(body.max_tokens)
			},
		)
	})
})
