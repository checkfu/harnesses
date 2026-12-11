import {
	NATIVE_RELAY_ORIGIN,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPT_HEADER,
	nativeStepReceiptToken,
} from "@checkfu/harnesses/native-protocol"

export const nativeReceiptCases = [
	"native-receipt",
	"native-uncertain",
	"native-legacy",
	"native-tool",
	"native-tool-rollback",
]
export const nativeFixtureRequest = {
	operationId: "turn:1",
	turn: 1,
	provider: "openrouter",
	modelId: "openrouter/deepseek/deepseek-v4-flash",
	system: null,
	text: "Give a short reply.",
	unpublishedOperationIds: [],
}
const refusal = "This request was refused."
const tool = { type: "tool_call", id: "read-report", name: "read", arguments: { path: "/report" } }
const afterTool = "The report was read once."
const frame = (/** @type {object} */ value) => `data: ${JSON.stringify(value)}\n\n`

/**
 * Workerd runs the public relay and uses SQLite storage. The transport loses the container's
 * response at a precise point after the fixture model finishes.
 * @param {DurableObjectState} ctx
 * @param {string} mode
 * @param {(request: Request) => Promise<Response>} relay
 * @returns {Pick<import("@checkfu/harnesses").AlternateSessionOptions, "providerConfig" | "nativeStep"> & { harness: "grok-build" }}
 */
export function nativeReceiptFixture(ctx, mode, relay) {
	const { storage } = ctx
	const toolMode = mode === "native-tool" || mode === "native-tool-rollback"
	/** @typedef {{ calls: number, dispatches: number, callbacks: number[], outputTokenLimit?: number | null }} Fixture */
	const fixture = () =>
		/** @type {Fixture | undefined} */ (storage.kv.get("native-fixture")) ?? {
			calls: 0,
			dispatches: 0,
			callbacks: [],
		}
	return {
		harness: "grok-build",
		providerConfig: {
			env: {},
			managedProviderFetch: (provider) =>
				provider === "openrouter"
					? async (input, init) => {
							const outputTokenLimit =
								mode === "native-receipt"
									? ((await new Request(input, init).json()).max_completion_tokens ?? null)
									: undefined
							const current = fixture()
							storage.kv.put("native-fixture", {
								...current,
								dispatches: current.dispatches + 1,
								...(outputTokenLimit === undefined ? {} : { outputTokenLimit }),
							})
							const delta = toolMode
								? {
										content: afterTool,
										...(current.dispatches === 0
											? {
													reasoning: "I need the report.",
													reasoning_content: "An alias must not be repeated.",
												}
											: { reasoning_content: "The approved tool returned the report." }),
										reasoning_details: [{ type: "reasoning.encrypted", data: "Opaque payload." }],
									}
								: { refusal }
							const body =
								frame({ choices: [{ index: 0, delta, finish_reason: null }] }) +
								frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
								frame({ choices: [], usage: { prompt_tokens: 19, completion_tokens: 7 } }) +
								"data: [DONE]\n\n"
							return new Response(body, { headers: { "content-type": "text/event-stream" } })
						}
					: undefined,
		},
		nativeStep: async (step, signal) => {
			const current = fixture()
			storage.kv.put("native-fixture", { ...current, calls: current.calls + 1 })
			const headers = {
				authorization: `Bearer ${step.relayToken}`,
				"content-type": "application/json",
			}
			const model = await relay(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						model: step.model,
						messages: [{ role: "user", content: step.input }],
						...(mode === "native-receipt" ? { max_completion_tokens: 64_000 } : {}),
						stream: true,
					}),
					signal,
				}),
			)
			if (!model.ok || !(await model.text()).includes(toolMode ? afterTool : refusal)) {
				throw new Error("The fixture model did not complete the expected response.")
			}
			if (toolMode && step.results.length > 0) {
				const result = step.results[0]
				if (result?.id !== tool.id || result.isError || result.text !== "Report read.") {
					throw new Error("The native step did not receive the approved tool result.")
				}
				return { type: "reply", text: afterTool }
			}
			const callbacks = []
			if (mode === "native-receipt" || toolMode) {
				const result = toolMode ? tool : { type: "reply", text: "Engine placeholder." }
				/** @param {string  } [token] */
				const confirm = async (token) =>
					(
						await relay(
							new Request(`${NATIVE_RELAY_ORIGIN}/step-receipt`, {
								method: "POST",
								headers:
									token === undefined
										? headers
										: { ...headers, [NATIVE_STEP_RECEIPT_HEADER]: token },
								body: JSON.stringify({ ...result, protocol: NATIVE_STEP_PROTOCOL }),
								signal,
							}),
						)
					).status
				callbacks.push(await confirm(), await confirm(crypto.randomUUID()))
				const token = step[nativeStepReceiptToken]
				if (token === undefined) {
					throw new Error("The fixture did not receive a completion token.")
				}
				callbacks.push(await confirm(token), await confirm(token))
			}
			storage.kv.put("native-fixture", { ...fixture(), callbacks })
			await storage.sync()
			ctx.abort("Fixture eviction before delivery of the native step response.")
			throw new Error("The fixture isolate did not stop.")
		},
	}
}
