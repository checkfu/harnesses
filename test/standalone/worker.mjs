import { DurableObject } from "cloudflare:workers"
import {
	HarnessActionAnswer,
	HarnessTurnRequest,
	makeHarnessSession,
	staticPiProviderRuntime,
} from "@checkfu/harnesses"
import {
	CUSTOM_HARNESS_STREAM_TYPE,
	CustomHarnessRequest,
	CustomHarnessRequestV2,
} from "@checkfu/harnesses/custom-harness"
import { durableSessionMcp } from "@checkfu/harnesses/mcp"
import { makeModelUsageRecorder, ModelUsageCalls } from "@checkfu/harnesses/usage"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { modelResponse, piPausePrompt } from "./messages.mjs"
import { deepSeekImage, mcpImageName } from "./deepseek-image.mjs"
import {
	conformanceModelOrigin,
	conformanceSessionOf,
	conformanceWorkspace,
	readToolEvents,
} from "./conformance/fixture.mjs"
import { conformanceSteppedSessionOptions } from "./conformance/stepped-fixture.mjs"
import { hostNoteResult } from "./conformance/host-tool-result.ts"
import { OpenCodeReceiptProbe, receiptPath } from "./opencode-receipt.mjs"
import { nativeReceiptCases, nativeReceiptFixture } from "./native-step-receipt.mjs"

export { OpenCodeReceiptProbe }

const endpoint = "https://harness.example.com/step"
const token = "fixture-service-token"
const credentialReference = "customer-vault/model-key"
const decodeRequest = Schema.decodeUnknownSync(CustomHarnessRequest)
const decodeVersionedRequest = Schema.decodeUnknownSync(
	Schema.Union([CustomHarnessRequest, CustomHarnessRequestV2]),
	{ onExcessProperty: "error" },
)
const decodeUsageAdmission = Schema.decodeUnknownSync(ModelUsageCalls.beginModelUsage.args)
const decodeUsageSettlement = Schema.decodeUnknownSync(ModelUsageCalls.settleModelUsage.args)
const decodeAnswer = Schema.decodeUnknownSync(
	Schema.Struct({ id: Schema.String, answer: HarnessActionAnswer }),
)
const recoverInput = {
	operationId: Schema.String,
	segment: Schema.optionalKey(Schema.Int),
}
const decodeRecovery = Schema.decodeUnknownSync(Schema.Struct(recoverInput))
const decodePause = Schema.decodeUnknownSync(
	Schema.Struct({ ...recoverInput, pause: Schema.String }),
)
const decodeTurn = Schema.decodeUnknownSync(HarnessTurnRequest)
const decodeNote = Schema.decodeUnknownSync(
	Schema.Struct({ note: Schema.Literals(["Vancouver", "Toronto"]) }),
)
const decodeReport = Schema.decodeUnknownSync(Schema.Struct({ path: Schema.Literal("/report") }))

// A BYOH service can use the wire entry point independently of the session.
/** @type {typeof fetch} */
const customStep = async (input, init) => {
	const request = new Request(input, init)
	if (request.url !== endpoint || request.headers.get("authorization") !== `Bearer ${token}`) {
		return new Response(null, { status: 401 })
	}
	const step = decodeRequest(await request.json())
	if (!("effort" in step) || step.effort !== "low") {
		return new Response(null, { status: 422 })
	}
	if (
		step.step === 1 &&
		step.tools.some((tool) => tool.name === "current_weather") &&
		step.tool_results.length === 0
	) {
		return Response.json({
			version: 1,
			type: "tool_call",
			id: "weather",
			name: "current_weather",
			arguments: { city: "Vancouver" },
		})
	}
	const result = step.tool_results[0]
	if (step.step !== 2 || result?.id !== "weather" || result.is_error) {
		return new Response(null, { status: 409 })
	}
	const text = `Weather in ${result.arguments.city}: ${result.text}`
	return new Response(
		[
			{ version: 1, type: "text_delta", text },
			{ version: 1, type: "reply", text },
		]
			.map((frame) => JSON.stringify(frame))
			.join("\n") + "\n",
		{ headers: { "content-type": CUSTOM_HARNESS_STREAM_TYPE } },
	)
}

/** @type {typeof fetch} */
const customBuiltinStep = async (input, init) => {
	const request = new Request(input, init)
	if (request.url !== endpoint || request.headers.get("authorization") !== `Bearer ${token}`) {
		return new Response(null, { status: 401 })
	}
	const step = decodeRequest(await request.json())
	if (
		!step.tools.some(({ name }) => name === "read") ||
		step.tools.some(({ name }) => name === "write")
	) {
		return new Response(null, { status: 422 })
	}
	if (step.step === 1) {
		return Response.json({
			version: 1,
			type: "tool_call",
			id: "read-report",
			name: "read",
			arguments: { path: "/report" },
		})
	}
	const read = step.tool_results.find(({ id }) => id === "read-report")
	if (step.step !== 2 || read?.is_error !== false || read.text !== "Report read.") {
		return new Response(null, { status: 409 })
	}
	return Response.json({ version: 1, type: "reply", text: "Approved report read." })
}

/**
 * @param {DurableObjectStorage} storage
 * @param {ReadonlyArray<1 | 2>} [versions]
 * @param {boolean} [toolHistory]
 * @returns {typeof fetch}
 */
const customVersionedStep =
	(storage, versions = [1, 2], toolHistory = false) =>
	async (input, init) => {
		const request = new Request(input, init)
		if (request.url !== endpoint || request.headers.get("authorization") !== `Bearer ${token}`) {
			return new Response(null, { status: 401 })
		}
		const observation = "custom-protocol-requests"
		/** @param {{ method: "GET" } | { method: "POST", step: ReturnType<typeof decodeVersionedRequest> }} row */
		const record = (row) => {
			const rows = storage.kv.get(observation)
			storage.kv.put(observation, [...(Array.isArray(rows) ? rows : []), row])
		}
		if (request.method === "GET") {
			record({ method: "GET" })
			return Response.json(
				{ versions, image_models: ["weather"] },
				toolHistory && storage.kv.get("custom-history-withdrawn") !== true
					? { headers: { "custom-harness-features": "tool-history" } }
					: undefined,
			)
		}
		const step = decodeVersionedRequest(await request.json())
		record({ method: "POST", step })
		if (step.input === "Recall the previous weather receipt.") {
			const previous = step.version === 2 ? step.history.at(-1)?.tool_results?.[0] : undefined
			return Response.json({
				version: step.version,
				type: "reply",
				text:
					previous === undefined
						? "No retained tool receipt."
						: `Previously reported: ${previous.text}`,
			})
		}
		if (step.step === 1) {
			return Response.json({
				version: step.version,
				type: "tool_call",
				id: "weather",
				name: "current_weather",
				arguments: { city: "Vancouver" },
			})
		}
		if (step.model.startsWith("checkfu/")) {
			return Response.json(
				step.step === 2
					? {
							version: step.version,
							type: "tool_call",
							id: "managed-model",
							name: "checkfu_generate_text",
							arguments: { prompt: "Generate a long managed result." },
						}
					: { version: step.version, type: "reply", text: "Generated the managed result." },
			)
		}
		return Response.json({
			version: step.version,
			type: "reply",
			text: step.tool_results[0]?.text,
			...(step.version === 2 ? { thinking: "Read the supplied result." } : {}),
		})
	}

/** @returns {import("@checkfu/harnesses").PiWorkspace} */
const workspace = () => ({
	declarations: async () => [
		{
			name: "read_host_note",
			description: "Read the host's note.",
			parameters: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
			parallel: true,
		},
	],
	enter: async () => true,
	call: async (_turn, call) => {
		if (call.name !== "read_host_note") {
			throw new Error("Unexpected workspace tool.")
		}
		return {
			content: [{ type: "text", text: hostNoteResult(decodeNote(call.arguments).note) }],
			isError: false,
		}
	},
	saveToolResultFiles: async () => false,
	writeScriptOutput: async () => undefined,
})

/** @param {DurableObjectStorage} storage @returns {import("@checkfu/harnesses").PiWorkspace} */
const reportWorkspace = (storage) => ({
	...workspace(),
	declarations: async () => [
		...["read", "write"].map((name) => ({
			name,
			description: `Workspace ${name}`,
			parameters: { type: /** @type {const} */ ("object") },
		})),
		{
			name: "read_host_note",
			description: "Read the host's note.",
			parameters: {
				type: /** @type {const} */ ("object"),
				properties: { note: { type: "string" } },
				required: ["note"],
			},
			parallel: true,
		},
	],
	call: async (_turn, call) => {
		if (call.name === "read_host_note") {
			const count = Number(storage.kv.get("workspace-count") ?? 0)
			storage.kv.put("workspace-count", count + 1)
			return {
				content: [{ type: "text", text: hostNoteResult(decodeNote(call.arguments).note) }],
				isError: false,
			}
		}
		if (call.name !== "read" && call.name !== "write") {
			throw new Error("Unexpected workspace dispatch.")
		}
		decodeReport(call.arguments)
		const count = Number(storage.kv.get("workspace-count") ?? 0)
		storage.kv.put("workspace-count", count + 1)
		const text = call.name === "read" ? "Report read." : "Report written."
		return { content: [{ type: "text", text }], isError: false }
	},
})

/**
 * @param {DurableObjectState} state
 * @param {(request: Request) => Promise<Response>} relay
 * @param {NonNullable<import("@checkfu/harnesses").AlternateSessionOptions["deepSeekImages"]>["binding"] | undefined} deepSeekImages
 * @returns {import("@checkfu/harnesses").HarnessSessionOptions}
 */
const sessionOptions = (state, relay, deepSeekImages) => {
	const usage = makeModelUsageRecorder({
		begin: async (input) => {
			const [admission] = decodeUsageAdmission([input])
			state.storage.kv.put("admission", admission)
			const count = Number(state.storage.kv.get("model-admissions") ?? 0)
			state.storage.kv.put("model-admissions", count + 1)
			return { ok: true }
		},
		settle: async (input) => {
			const [settlement] = decodeUsageSettlement([input])
			state.storage.kv.put("settlement", settlement)
			return { ok: true }
		},
	})
	const createMcp = durableSessionMcp(
		state.storage,
		() => {
			throw new Error("This journey has no credentialed servers.")
		},
		async () => "empty",
	)
	const common = { state, workspace, usage, createMcp }
	const providerConfig = { env: { ANTHROPIC_API_KEY: "fixture-model-key" } }
	const name = state.id.name?.slice("host/".length) ?? ""
	if (nativeReceiptCases.includes(name)) {
		return {
			...common,
			...nativeReceiptFixture(state, name, relay),
			workspace: () => reportWorkspace(state.storage),
		}
	}
	const conformance = conformanceSessionOf(name)
	if (conformance !== undefined) {
		const baseUrl = conformanceModelOrigin(conformance)
		const host = {
			...common,
			workspace: () =>
				conformance.suite !== "tools"
					? reportWorkspace(state.storage)
					: conformanceWorkspace(state.storage, workspace()),
		}
		// Use ordinary Messages endpoints so the wire contains the full history.
		// Pi's direct Anthropic route can send only a thread continuation.
		const config = { ...providerConfig, baseUrlOverrides: { anthropic: baseUrl } }
		switch (conformance.harness) {
			case "pi":
				return {
					...host,
					harness: "pi",
					providers: staticPiProviderRuntime(config),
					codeMode: () => {
						throw new Error("Conformance did not request Code Mode.")
					},
				}
			case "deepseek":
				return {
					...host,
					harness: "deepseek",
					providerConfig,
					deepSeek: { key: "fixture-model-key", baseUrl },
				}
			case "opencode":
				return { ...host, harness: "opencode", providerConfig: config }
			default:
				return conformanceSteppedSessionOptions(host, conformance.harness, baseUrl, relay)
		}
	}
	switch (name) {
		case "custom-managed-output":
			return {
				...common,
				harness: "custom",
				providerConfig: {
					...providerConfig,
					baseUrlOverrides: { anthropic: "http://127.0.0.1:33309" },
				},
				custom: { endpoint, token, protocol: 2, fetch: customVersionedStep(state.storage) },
			}
		case "custom-v2":
		case "custom-v2-rollback":
		case "custom-v2-unavailable":
		case "custom-v2-history":
		case "custom-v2-history-legacy":
		case "custom-v2-history-rollback":
			return {
				...common,
				harness: "custom",
				providerConfig,
				custom: {
					endpoint,
					token,
					protocol: 2,
					...(name.startsWith("custom-v2-history")
						? { historyScope: "fixture-weather-authority" }
						: {}),
					fetch: customVersionedStep(
						state.storage,
						name === "custom-v2-unavailable" ? [1] : [1, 2],
						name === "custom-v2-history" || name === "custom-v2-history-rollback",
					),
				},
			}
		case "custom-builtins":
			return {
				...common,
				harness: "custom",
				providerConfig,
				custom: { endpoint, token, fetch: customBuiltinStep },
				workspace: () => reportWorkspace(state.storage),
			}
		case "pi":
			return {
				...common,
				harness: "pi",
				providers: staticPiProviderRuntime({
					...providerConfig,
					managedProviderFetch: () => (input, init) =>
						modelResponse(new Request(input, init), (payload) => {
							const body = JSON.stringify(payload)
							if (body.includes("Weather receipt for Toronto is cloudy.")) {
								return "Pi resumed both tool calls."
							}
							if (body.includes("Host note Toronto read.")) {
								return {
									id: "toolu_weather_toronto",
									name: "current_weather",
									input: { city: "Toronto" },
								}
							}
							if (body.includes("Weather receipt for Vancouver is sunny.")) {
								return {
									id: "toolu_note_toronto",
									name: "read_host_note",
									input: { note: "Toronto" },
								}
							}
							if (body.includes("Host note Vancouver read.")) {
								return {
									id: "toolu_weather_vancouver",
									name: "current_weather",
									input: { city: "Vancouver" },
								}
							}
							return body.includes(piPausePrompt)
								? {
										id: "toolu_note_vancouver",
										name: "read_host_note",
										input: { note: "Vancouver" },
									}
								: "Installed Pi reply."
						}),
				}),
				codeMode: () => {
					throw new Error("This journey did not request Code Mode.")
				},
			}
		case "deepseek-host":
			return {
				...common,
				harness: "deepseek",
				providerConfig: {
					env: {},
					managedProviderFetch: (provider) =>
						provider === "deepseek"
							? async (input, init) => {
									const request = new Request(input, init)
									return fetch(new Request("https://provider.invalid/v1/messages", request))
								}
							: undefined,
				},
			}
		case "deepseek-custody":
			return {
				...common,
				harness: "deepseek",
				providerConfig: { env: {} },
				modelCredentials: {
					has: async (id, provider) =>
						id === credentialReference &&
						provider === "deepseek" &&
						state.storage.kv.get("revoked") !== true,
					fetch: (id, provider) => (input, init) => {
						if (id !== credentialReference || provider !== "deepseek") {
							throw new Error("The host received the wrong credential reference.")
						}
						const request = new Request(input, init)
						request.headers.set("x-key-issuer", "standalone-host")
						return fetch(new Request("https://provider.invalid/v1/messages", request))
					},
				},
			}
		case "deepseek":
		case "deepseek-vision":
		case "deepseek-vision-routed":
		case "deepseek-vision-text-only":
		case "deepseek-vision-tool-output":
		case "deepseek-vision-large-tool-output":
		case "deepseek-vision-tool-binding-loss":
		case "deepseek-vision-text-tool-output":
		case "deepseek-vision-mcp-tool-output":
		case "deepseek-vision-mcp-text-output":
		case "deepseek-vision-mcp-no-binding":
		case "deepseek-no-images":
		case "deepseek-rejected-direct":
		case "deepseek-rejected-routed":
			return {
				...common,
				harness: "deepseek",
				providerConfig,
				deepSeek: { key: "fixture-model-key", baseUrl: "https://provider.invalid" },
				openRouter: { key: "fixture-model-key", baseUrl: "https://provider.invalid" },
				...(name.startsWith("deepseek-vision-mcp-")
					? {
							workspace: () => ({
								...workspace(),
								saveToolResultFiles: async (_turn, files) => {
									state.storage.kv.put(
										"mcp-image-files",
										files.map(({ name, content }) => ({
											name,
											bytes: typeof content === "string" ? content : [...content],
										})),
									)
									return true
								},
							}),
							createMcp: () => ({
								publish: () => true,
								discover: async () => {},
								mcpErrors: () => [],
								managedTools: () => [
									{
										name: mcpImageName,
										publicName: mcpImageName,
										server: "fixture",
										description: "Get a connector image.",
										parameters: { type: "object" },
										outputSchema: undefined,
										permission: "allow",
										execute: async () => {
											const calls = Number(state.storage.kv.get("mcp-image-calls") ?? 0)
											state.storage.kv.put("mcp-image-calls", calls + 1)
											return {
												ok: true,
												isError: false,
												content: [
													{ type: "text", text: "The connector image." },
													{
														type: "image",
														mimeType: deepSeekImage.media_type,
														data: deepSeekImage.data,
													},
												],
											}
										},
									},
								],
							}),
						}
					: {}),
				...(deepSeekImages !== undefined &&
				name.startsWith("deepseek-vision") &&
				!name.endsWith("-no-binding")
					? { deepSeekImages: { binding: deepSeekImages, maxInputImages: 10 } }
					: {}),
			}
		case "opencode":
			return { ...common, harness: "opencode", providerConfig }
		default:
			return {
				...common,
				harness: "custom",
				providerConfig,
				custom: { endpoint, token, fetch: customStep },
			}
	}
}

export class Session extends DurableObject {
	/** @type {Promise<import("@checkfu/harnesses").RelayHarnessSession>} */
	#session = Effect.runPromise(
		makeHarnessSession(
			sessionOptions(
				this.ctx,
				async (request) => (await this.#session).fetch(request),
				this.env.IMAGES,
			),
		),
	)

	/**
	 * @override
	 * @param {Request} request
	 */
	async fetch(request) {
		const session = await this.#session
		const pathname = new URL(request.url).pathname
		if (manualImageRecovery.has(pathname.split("/")[1] ?? "")) {
			this.ctx.storage.kv.put("fixture-manual-image-recovery", true)
		}
		if (pathname.endsWith("/workspace-count")) {
			return Response.json(this.ctx.storage.kv.get("workspace-count") ?? 0)
		}
		if (pathname === "/custom-v2-history/withdraw-history" && request.method === "POST") {
			this.ctx.storage.kv.put("custom-history-withdrawn", true)
			return Response.json({ ok: true })
		}
		if (pathname.endsWith("/custom-protocol-requests")) {
			return Response.json(this.ctx.storage.kv.get("custom-protocol-requests") ?? [])
		}
		if (pathname.endsWith("/mcp-image-record")) {
			return Response.json({
				calls: this.ctx.storage.kv.get("mcp-image-calls"),
				files: this.ctx.storage.kv.get("mcp-image-files"),
			})
		}
		if (pathname.endsWith("/model-admissions")) {
			return Response.json(this.ctx.storage.kv.get("model-admissions") ?? 0)
		}
		if (pathname.endsWith("/conformance-tool-events")) {
			return Response.json(readToolEvents(this.ctx.storage))
		}
		if (pathname.endsWith("/native-fixture")) {
			return Response.json(this.ctx.storage.kv.get("native-fixture"))
		}
		if (pathname.endsWith("/receipt")) {
			return Response.json({
				admission: this.ctx.storage.kv.get("admission"),
				settlement: this.ctx.storage.kv.get("settlement"),
			})
		}
		if (pathname === "/deepseek-custody/revoke") {
			this.ctx.storage.kv.put("revoked", true)
			return Response.json({ ok: true })
		}
		if (pathname === "/deepseek/restore-legacy-binding") {
			this.ctx.storage.kv.delete("harness-model-binding")
			return Response.json({ ok: true })
		}
		if (pathname.endsWith("/answer")) {
			const { id, answer } = decodeAnswer(await request.json())
			return Effect.runPromise(
				session.answerCall(id, answer).pipe(
					Effect.match({
						onSuccess: (value) => Response.json(value),
						onFailure: ({ error_type }) => Response.json({ error_type }, { status: 422 }),
					}),
				),
			)
		}
		if (pathname.endsWith("/pending-result-images")) {
			const id = new URL(request.url).searchParams.get("id")
			if (
				id === null ||
				!("pendingToolResultImages" in session) ||
				typeof session.pendingToolResultImages !== "function"
			) {
				return new Response(null, { status: 404 })
			}
			return Response.json(await Effect.runPromise(session.pendingToolResultImages(id)))
		}
		if (pathname.endsWith("/recover")) {
			const { operationId, segment } = decodeRecovery(await request.json())
			return Response.json(await Effect.runPromise(session.recoverTurn(operationId, segment)))
		}
		if (pathname.endsWith("/pause")) {
			const { operationId, pause, segment } = decodePause(await request.json())
			return Response.json(await Effect.runPromise(session.pauseUsage(operationId, pause, segment)))
		}
		return Response.json(await Effect.runPromise(session.runTurn(decodeTurn(await request.json()))))
	}

	/**
	 * @override
	 * @param {AlarmInvocationInfo} [info]
	 */
	async alarm(info) {
		// These cases explicitly resume after restarting with different code or
		// bindings. Keep the normal alarm out of that window.
		if (this.ctx.storage.kv.get("fixture-manual-image-recovery") === true) {
			return
		}
		await Effect.runPromise((await this.#session).alarm(info))
	}
}

const manualImageRecovery = new Set([
	"deepseek-vision-large-tool-output",
	"deepseek-vision-tool-binding-loss",
])

const durableHarnesses = new Set([
	...nativeReceiptCases,
	"custom-builtins",
	"custom-managed-output",
	"custom-v2",
	"custom-v2-rollback",
	"custom-v2-unavailable",
	"custom-v2-history",
	"custom-v2-history-legacy",
	"custom-v2-history-rollback",
	"pi",
	"deepseek",
	"deepseek-vision",
	"deepseek-vision-routed",
	"deepseek-vision-text-only",
	"deepseek-vision-tool-output",
	"deepseek-vision-large-tool-output",
	"deepseek-vision-tool-binding-loss",
	"deepseek-vision-text-tool-output",
	"deepseek-vision-mcp-tool-output",
	"deepseek-vision-mcp-text-output",
	"deepseek-vision-mcp-no-binding",
	"deepseek-no-images",
	"deepseek-rejected-direct",
	"deepseek-rejected-routed",
	"deepseek-host",
	"deepseek-custody",
	"opencode",
])

/** @type {ExportedHandler<{ SESSIONS: DurableObjectNamespace<Session>, RECEIPTS: DurableObjectNamespace<OpenCodeReceiptProbe> }>} */
export default {
	fetch: (request, env) => {
		const path = new URL(request.url).pathname
		if (path.startsWith(receiptPath)) {
			return env.RECEIPTS.getByName(path.slice(receiptPath.length)).fetch(request)
		}
		const name = path.split("/")[1] ?? ""
		const harness = durableHarnesses.has(name) || conformanceSessionOf(name) !== undefined
		return env.SESSIONS.getByName(`host/${harness ? name : "custom"}`).fetch(request)
	},
}
