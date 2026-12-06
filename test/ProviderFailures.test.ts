import type { AssistantMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import {
	MAX_PROVIDER_FAILURE_TEXT_LENGTH,
	PROVIDER_FAILURE_MESSAGE,
	classifyProviderFailure,
	providerFailureOf,
	redactProviderErrorText,
	settleProviderFailure,
	statusFromErrorMessage,
	withProviderStatus,
} from "../src/Providers/ProviderFailures.ts"

describe("classifying provider failures", () => {
	it.each([
		[429, "Rate limit reached", "model_rate_limited_error", true],
		[429, "You exceeded your current quota: insufficient_quota", "billing_error", false],
		[529, "Overloaded", "model_overloaded_error", true],
		[503, "The model is overloaded", "model_overloaded_error", true],
		[503, "Service Unavailable", "model_request_failed_error", true],
		[500, "Internal error", "model_request_failed_error", true],
		[408, "Request Timeout", "model_request_failed_error", true],
		[402, "Payment Required", "billing_error", false],
		[400, "Your credit balance is too low", "billing_error", false],
		[403, "Monthly quota exceeded", "billing_error", false],
		[401, "Invalid API key", "model_authentication_error", false],
		[403, "Forbidden", "model_authentication_error", false],
		[400, "Provider returned error", "model_request_failed_error", false],
		[404, "Model not found", "model_request_failed_error", false],
	] as const)("maps %i %s", (status, errorMessage, error_type, retryable) => {
		expect(classifyProviderFailure({ status, errorMessage, provider: "openrouter" })).toEqual({
			error_type,
			retryable,
			message: `OpenRouter returned ${status}: ${errorMessage}`,
		})
	})

	it("reads the status pi-ai leads its error text with", () => {
		expect(statusFromErrorMessage('402: {"message":"m"}')).toBe(402)
		expect(statusFromErrorMessage('400 {"type":"error"}')).toBe(400)
		expect(statusFromErrorMessage("openrouter API error (429): slow down")).toBe(429)
		expect(statusFromErrorMessage("fetch failed: connect ECONNREFUSED 127.0.0.1:443")).toBe(
			undefined,
		)
		expect(statusFromErrorMessage("2048 tokens is too many")).toBe(undefined)
	})

	it("prefers the observed status over the text", () => {
		expect(
			classifyProviderFailure({ status: 401, errorMessage: "500 broken", provider: "openai" }),
		).toMatchObject({ error_type: "model_authentication_error", retryable: false })
	})

	it("treats a failure without a status as a transient request failure", () => {
		expect(
			classifyProviderFailure({ errorMessage: "fetch failed: socket hang up", provider: "openai" }),
		).toEqual({
			error_type: "model_request_failed_error",
			retryable: true,
			message: "OpenAI request failed: fetch failed: socket hang up",
		})
		expect(
			classifyProviderFailure({ errorMessage: "insufficient_quota", provider: "openai" }),
		).toMatchObject({ error_type: "billing_error", retryable: false })
	})

	it("keeps the old message when nothing was captured", () => {
		expect(classifyProviderFailure({ provider: "openai" })).toEqual({
			error_type: "model_request_failed_error",
			retryable: true,
			message: PROVIDER_FAILURE_MESSAGE,
		})
	})

	it("names an unknown provider by its id", () => {
		expect(
			classifyProviderFailure({ status: 500, errorMessage: "boom", provider: "my-gateway" })
				.message,
		).toBe("my-gateway returned 500: boom")
	})

	it("reports the OpenRouter credit shortfall as a billing error", () => {
		expect(
			classifyProviderFailure({
				errorMessage:
					'402: {"message":"This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford 5000. To increase, visit https://openrouter.ai/settings/credits?ref=abc","code":402}',
				provider: "openrouter",
			}),
		).toEqual({
			error_type: "billing_error",
			retryable: false,
			message:
				"OpenRouter returned 402: This request requires more credits, or fewer max_tokens. You requested up to 128000 tokens, but can only afford 5000. To increase, visit https://openrouter.ai/settings/credits",
		})
	})
})

describe("redacting provider error text", () => {
	it("prefers the body's message", () => {
		expect(
			redactProviderErrorText(
				'400 {"type":"error","error":{"type":"invalid_request_error","message":"bad request"},"echo":"raw"}',
			),
		).toBe("bad request")
		expect(redactProviderErrorText('{"message":"top level"}')).toBe("top level")
		expect(redactProviderErrorText('{"error":"plain"}\nraw metadata')).toBe("plain")
	})

	it("strips credentials and query strings", () => {
		const redacted = redactProviderErrorText(
			"Authorization: Bearer abc.def.ghi failed; key sk-or-v1-0123456789abcdef, AIzaSyA0123456789abcdefghijklmn, api_key=hunter2&x=1 at https://example.test/v1/models?key=secret#frag",
		)
		expect(redacted).toBe(
			"Authorization: Bearer [redacted] failed; key [redacted], [redacted], api_key=[redacted]&x=1 at https://example.test/v1/models",
		)
	})

	it("collapses whitespace", () => {
		expect(redactProviderErrorText("  a \n\n b\t c  ")).toBe("a b c")
	})

	it("caps the length without splitting a surrogate pair", () => {
		const long = `${"x".repeat(MAX_PROVIDER_FAILURE_TEXT_LENGTH - 1)}😀tail`
		const redacted = redactProviderErrorText(long)
		expect(redacted.length).toBe(MAX_PROVIDER_FAILURE_TEXT_LENGTH - 1)
		expect(redactProviderErrorText("y".repeat(5000)).length).toBe(
			MAX_PROVIDER_FAILURE_TEXT_LENGTH,
		)
	})
})

describe("settling a failed assistant message", () => {
	const failed = (errorMessage: string): AssistantMessage => ({
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "openrouter",
		model: "anthropic/claude-sonnet-5.5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: 0,
	})

	it("drops the error text of a permanent failure and keeps its classification", () => {
		const message = failed("Provider returned error")
		withProviderStatus(message, 400)
		settleProviderFailure(message)
		expect(message.errorMessage).toBeUndefined()
		expect(providerFailureOf(message)).toEqual({
			error_type: "model_request_failed_error",
			retryable: false,
			message: "OpenRouter returned 400: Provider returned error",
		})
	})

	it("keeps the error text of a transient failure for the durable retry", () => {
		const message = failed("503 Service Unavailable")
		settleProviderFailure(message)
		expect(message.errorMessage).toBe("503 Service Unavailable")
		expect(providerFailureOf(message)).toMatchObject({
			error_type: "model_request_failed_error",
			retryable: true,
		})
	})
})
