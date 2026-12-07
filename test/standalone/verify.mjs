import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import cloudflare from "@alchemy.run/cloudflare-runtime/rolldown"
import { HARNESS_IDS, HarnessTurnRequest, turnOperationId } from "@checkfu/harnesses"
import {
	HarnessTurnRequest as hostTurnRequest,
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_QUERY_INTEGER,
	MAX_TOOL_CALLS_PER_TURN,
	chatGatewayEffortFormat,
	harnessAcceptsImages,
	harnessCapabilities,
	truncateText,
} from "@checkfu/harnesses/session-protocol"
import { harnessStorageManifest } from "@checkfu/harnesses/storage-manifest"
import { startFakeOpenAIResponsesServer } from "@checkfu/harnesses/testing/openai-responses"
import { ModelPricingSnapshot } from "@checkfu/harnesses/usage"
import { harnessWorkerdPlugins } from "@checkfu/harnesses/workerd"
import { harnessWorkerdPlugins as previousWorkerdPlugins } from "@checkfu/harnesses-previous/workerd"
import * as Schema from "effect/Schema"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { rolldown } from "rolldown"
import { makeApprovalConformance } from "./conformance/approvals.mjs"
import { conformanceModelRoute } from "./conformance/fixture.mjs"
import { makeDurableConformance } from "./conformance/in-do.mjs"
import { makeToolLimitConformance } from "./conformance/tool-limits.mjs"
import knownGaps from "./conformance/known-gaps.json" with { type: "json" }
import { modelResponse, piPausePrompt } from "./messages.mjs"
import { verifyStarter } from "./verify-starter.mjs"
import { verifySessionWorker } from "./verify-session-worker.mjs"
import { verifyOpenCodeReceipt } from "./verify-opencode-receipt.mjs"
import { verifyNativeStepReceipts } from "./verify-native-step-receipt.mjs"

assert.equal(hostTurnRequest, HarnessTurnRequest)
assert.equal(MAX_MESSAGE_TEXT_LENGTH, 16_384)
assert.equal(MAX_QUERY_INTEGER, 999_999_999_999_999)
assert.equal(MAX_TOOL_CALLS_PER_TURN, 64)
assert.equal(truncateText("a😊b", 2), "a")
assert.deepEqual(Object.keys(harnessCapabilities).sort(), [...HARNESS_IDS].sort())
for (const harness of HARNESS_IDS) {
	assert.equal(harnessCapabilities[harness].toolCallOverflow, "fail-turn", harness)
	assert.equal(harnessCapabilities[harness].toolCallsPerTurn, MAX_TOOL_CALLS_PER_TURN, harness)
}
assert.deepEqual(HARNESS_IDS.filter((id) => harnessAcceptsImages(id, "user_message")), [
	"pi",
	"deepseek",
	"opencode",
	"codex",
	"claude-code",
	"antigravity",
	"grok-build",
])
assert.deepEqual(HARNESS_IDS.filter((id) => harnessAcceptsImages(id, "custom_tool_result")), ["pi"])
assert.equal(harnessAcceptsImages("constructor", "user_message"), false)
assert.deepEqual(
	HARNESS_IDS.filter((id) => harnessCapabilities[id].images.mcp === "workspace-file"),
	["deepseek", "custom"],
)
assert.deepEqual(HARNESS_IDS.filter((id) => harnessCapabilities[id].reasoningText), [
	"pi",
	"deepseek",
	"opencode",
	"codex",
	"claude-code",
	"antigravity",
	"grok-build",
])
assert.equal(chatGatewayEffortFormat("openrouter", "https://example.test"), "reasoning")
assert.equal(chatGatewayEffortFormat("custom", "https://ai-gateway.vercel.sh"), "reasoning")
assert.equal(
	chatGatewayEffortFormat("cloudflare-workers-ai", "https://example.test"),
	"reasoning_effort",
)
assert.equal(chatGatewayEffortFormat("custom", "https://example.test"), undefined)
assert.ok(harnessStorageManifest.some(({ id }) => id === "session-table:checkfu_turn_calls"))
assert.deepEqual(HARNESS_IDS, [
	"pi",
	"deepseek",
	"opencode",
	"custom",
	"codex",
	"claude-code",
	"antigravity",
	"grok-build",
])

const responses = await startFakeOpenAIResponsesServer(() => ({
	kind: "reply",
	text: "Installed Responses fixture.",
}))
try {
	const reply = await fetch(`${responses.baseUrl}/responses`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ input: [{ role: "user", content: "Test the installed fixture." }] }),
	})
	assert.equal(reply.status, 200)
	assert.match(await reply.text(), /event: response\.completed/u)
	assert.equal(responses.requests[0]?.lastUserText, "Test the installed fixture.")
} finally {
	await responses.close()
}

const compatibilityDate = "2026-11-17"
const compatibilityFlags = ["nodejs_compat"]
const directory = await mkdtemp(join(tmpdir(), "cloudflare-harness-"))
const script = join(directory, "worker.mjs")
const previousScript = join(directory, "previous-worker.mjs")

const hostWorkspacePrompt = "The host collects deliverables in /customer/exports."
const credentialPrompt = "Exercise the provider credential refusal."
const privateProviderError = "Private provider fixture diagnostic."
let deepSeekRequests = 0
const deepSeekEfforts = []
const deepSeekImageRequests = []
let custodiedDeepSeekRequests = 0
const openCodeEfforts = []
const openCodeReasoningPrompt = "Compare the two reasoning fixture choices."
const openCodeThinking = "The first choice preserves the original document."
const openCodeMessages = []
const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const deepSeekImage = {
	media_type: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGOQDD1BEmIY1TCqYfhqAAAf1jYQ+DKwBwAAAABJRU5ErkJggg==",
}
const deepSeekImagePrompt = "Read the attached image in DeepSeek."
const openCodeImagePrompt = "Read the attached image in OpenCode."
const expectOpenCodeImage = (messages) => {
	const input = messages.find(
		({ role, content }) =>
			role === "user" &&
			Array.isArray(content) &&
			content.some(({ type, text }) => type === "text" && text === openCodeImagePrompt),
	)
	assert.ok(input, "OpenCode did not send the image's owning user message.")
	assert.deepEqual(input.content.filter(({ type }) => type === "image"), [
		{ type: "image", source: { type: "base64", media_type: "image/png", data: png } },
	])
}
const conformance = {
	tools: makeDurableConformance(),
	approvals: makeApprovalConformance(),
	limits: makeToolLimitConformance(),
}
const startWorker = (path = script) =>
	new Miniflare(
		convertV4MiniflareOptions({
			compatibilityDate,
			compatibilityFlags,
			modulesRoot: directory,
			modules: [{ type: "ESModule", path }],
			durableObjects: {
				SESSIONS: { className: "Session", useSQLite: true },
				RECEIPTS: { className: "OpenCodeReceiptProbe", useSQLite: true },
			},
			images: { binding: "IMAGES" },
			resourcePersistencePath: join(directory, "storage"),
			outboundService: async (request) => {
				const { origin } = new URL(request.url)
				const route = conformanceModelRoute(origin)
				if (route !== undefined) return conformance[route.suite].fetch(route.harness, request)
				if (origin === "https://provider.invalid") {
					const payload = await request.clone().json()
					const body = JSON.stringify(payload)
					assert.ok(body.includes(hostWorkspacePrompt))
					deepSeekEfforts.push(payload.output_config?.effort)
					deepSeekRequests++
					if (body.includes(deepSeekImagePrompt)) {
						const owner = payload.messages.find(({ role, content }) =>
							role === "user" && content.some(({ text }) => text === deepSeekImagePrompt))
						assert.ok(owner)
						const images = owner.content.filter(({ type }) => type === "image")
						assert.equal(images.length, 10)
						for (const { source } of images) {
							assert.equal(source.type, "base64")
							assert.equal(source.media_type, "image/jpeg")
							assert.ok(Buffer.from(source.data, "base64").subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
						}
						deepSeekImageRequests.push(images)
					}
					if (body.includes(credentialPrompt)) {
						return Response.json({
							type: "error",
							error: { type: "authentication_error", message: privateProviderError },
						}, { status: 401 })
					}
					if (request.headers.get("x-key-issuer") === "standalone-host") {
						custodiedDeepSeekRequests++
					}
					return modelResponse(request, "Installed DeepSeek reply.",
						payload.output_config?.effort === "max" ? "Read the installed DeepSeek prompt." : undefined)
				}
				if (origin === "https://api.anthropic.com") {
					const payload = await request.clone().json()
					assert.ok(JSON.stringify(payload).includes(hostWorkspacePrompt))
					openCodeEfforts.push(payload.output_config?.effort)
					openCodeMessages.push(payload.messages)
					const last = payload.messages?.at(-1)?.content
					return modelResponse(
						request, "Installed OpenCode reply.",
						JSON.stringify(last)?.includes(openCodeReasoningPrompt) ? openCodeThinking : undefined,
					)
				}
				return new Response("Unexpected outbound traffic.", { status: 502 })
			},
		}),
	)
const post = async (mf, path, body) => {
	const response = await mf.dispatchFetch(`http://standalone.test${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
	assert.equal(response.status, 200, await response.clone().text())
	return response.json()
}
const turn = {
	operationId: turnOperationId(1),
	turn: 1,
	provider: "custom",
	modelId: "weather",
	effort: "low",
	system: null,
	text: "Get the weather in Vancouver.",
	unpublishedOperationIds: [],
	tools: JSON.stringify([
		{
			type: "custom",
			name: "current_weather",
			description: "Read the current weather in a city.",
			input_schema: {
				type: "object",
				properties: { city: { type: "string" } },
				required: ["city"],
			},
		},
	]),
}

const buildWorker = async (path, plugins, resolve) => {
	const bundle = await rolldown({
		input: "worker.mjs",
		plugins: [...plugins, cloudflare({ compatibilityDate, compatibilityFlags })],
		resolve,
	})
	try {
		await bundle.write({ file: path, format: "esm", codeSplitting: false })
	} finally {
		await bundle.close()
	}
}

let worker
try {
	await buildWorker(script, harnessWorkerdPlugins)
	await buildWorker(previousScript, previousWorkerdPlugins, {
		alias: {
			// The test transport uses both versions of the Worker and the same current wire codec.
			"@checkfu/harnesses/native-protocol": fileURLToPath(import.meta.resolve("@checkfu/harnesses/native-protocol")),
			"@checkfu/harnesses/custom-harness": fileURLToPath(import.meta.resolve("@checkfu/harnesses/custom-harness")),
			"@checkfu/harnesses": "@checkfu/harnesses-previous",
		},
	})
	worker = startWorker()
	const wrong = await post(worker, "/turn", { ...turn, harness: "pi" })
	assert.equal(wrong.error?.error_type, "harness_mismatch")
	const pending = await post(worker, "/turn", turn)
	assert.equal(pending.ok, "paused", JSON.stringify(pending))
	assert.equal(pending.calls.length, 1)
	assert.equal(pending.calls[0].awaits, "result")
	assert.deepEqual(pending.calls[0].input, { city: "Vancouver" })

	await worker.dispose()
	worker = startWorker()
	const recovered = await post(worker, "/recover", { operationId: turn.operationId })
	assert.deepEqual(recovered, pending)
	const answer = { type: "result", text: "sunny", is_error: false }
	assert.equal(
		await post(worker, "/answer", { id: pending.calls[0].tool_use_id, answer }),
		"delivered",
	)
	const completed = await post(worker, "/turn", turn)
	assert.equal(completed.ok, true, JSON.stringify(completed))
	assert.equal(completed.reply.text, "Weather in Vancouver: sunny")
	assert.deepEqual(await post(worker, "/turn", turn), completed)

	const versionedRequests = async (name = "custom-v2") =>
		(await worker.dispatchFetch(`http://standalone.test/${name}/custom-protocol-requests`)).json()
	await worker.dispose()
	worker = startWorker(previousScript)
	const oldCustomPause = await post(worker, "/custom-v2", turn)
	assert.equal(oldCustomPause.ok, "paused", JSON.stringify(oldCustomPause))
	assert.deepEqual((await versionedRequests()).map(({ method, step }) => [method, step?.version]), [["POST", 1]])
	await worker.dispose()
	worker = startWorker()
	assert.equal(await post(worker, "/custom-v2/answer", {
		id: oldCustomPause.calls[0].tool_use_id, answer,
	}), "delivered")
	assert.equal((await post(worker, "/custom-v2", turn)).reply.text, "sunny")
	assert.deepEqual((await versionedRequests()).map(({ method, step }) => [method, step?.version]), [
		["POST", 1], ["POST", 1],
	])

	const userImage = { media_type: "image/png", data: "iVBORw==" }
	const toolImage = { media_type: "image/webp", data: "UklGRg==" }
	const imageTurn = { ...turn, operationId: turnOperationId(2), turn: 2, images: [userImage] }
	const imagePause = await post(worker, "/custom-v2", imageTurn)
	assert.equal(imagePause.ok, "paused", JSON.stringify(imagePause))
	await worker.dispose()
	worker = startWorker()
	const imageAnswer = { ...answer, images: [toolImage] }
	const rejectedImage = await worker.dispatchFetch("http://standalone.test/custom-v2/answer", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			id: imagePause.calls[0].tool_use_id,
			answer: { ...imageAnswer, images: [{ ...toolImage, data: "AAAA".repeat(32_768) }] },
		}),
	})
	assert.equal(rejectedImage.status, 422)
	assert.deepEqual(await rejectedImage.json(), { error_type: "images_too_large" })
	assert.equal(await post(worker, "/custom-v2/answer", {
		id: imagePause.calls[0].tool_use_id, answer: imageAnswer,
	}), "delivered")
	const imageDone = await post(worker, "/custom-v2", imageTurn)
	assert.equal(imageDone.reply.thinking, "Read the supplied result.", JSON.stringify(imageDone))
	assert.deepEqual(await post(worker, "/custom-v2", imageTurn), imageDone)
	const observations = await versionedRequests()
	assert.deepEqual(observations.map(({ method, step }) => [method, step?.version]), [
		["POST", 1], ["POST", 1], ["GET", undefined], ["POST", 2], ["POST", 2],
	])
	assert.deepEqual(observations.slice(3).map(({ step }) => step.images), [[userImage], [userImage]])
	assert.deepEqual(observations[4].step.tool_results[0].content, [
		{ type: "text", text: "sunny" }, { type: "image", ...toolImage },
	])

	const rollbackPause = await post(worker, "/custom-v2-rollback", turn)
	assert.equal(rollbackPause.ok, "paused", JSON.stringify(rollbackPause))
	await worker.dispose()
	worker = startWorker(previousScript)
	assert.equal(await post(worker, "/custom-v2-rollback/answer", {
		id: rollbackPause.calls[0].tool_use_id, answer,
	}), "delivered")
	const rollback = await post(worker, "/custom-v2-rollback", turn)
	assert.deepEqual(rollback, { ok: false, error: { _tag: "TurnInterrupted" } })
	assert.deepEqual((await versionedRequests("custom-v2-rollback")).map(({ method }) => method), ["GET", "POST"])
	await worker.dispose()
	worker = startWorker()
	assert.deepEqual(await post(worker, "/custom-v2-rollback", turn), rollback)

	const builtinTurn = {
		...turn,
		text: "Read the workspace report after approval.",
		tools: undefined,
		builtins: {
			tools: { read: { policy: "always_ask" }, write: { enabled: false } },
		},
	}
	const countWorkspaceCalls = async () =>
		(await worker.dispatchFetch("http://standalone.test/custom-builtins/workspace-count")).json()
	const builtinPause = await post(worker, "/custom-builtins", builtinTurn)
	assert.equal(builtinPause.ok, "paused", JSON.stringify(builtinPause))
	assert.equal(builtinPause.calls.length, 1)
	const [builtinCall] = builtinPause.calls
	assert.equal(builtinCall.name, "read")
	assert.equal(builtinCall.awaits, "confirmation")
	assert.equal(builtinCall.mcp_server_name, "builtin")
	assert.equal(await countWorkspaceCalls(), 0)
	await worker.dispose()
	worker = startWorker()
	assert.deepEqual(
		await post(worker, "/custom-builtins/recover", { operationId: builtinTurn.operationId }),
		builtinPause,
	)
	assert.equal(
		await post(worker, "/custom-builtins/answer", {
			id: builtinCall.tool_use_id,
			answer: { type: "confirmation", allow: true, deny_message: "" },
		}),
		"delivered",
	)
	const builtinDone = await post(worker, "/custom-builtins", builtinTurn)
	assert.equal(builtinDone.ok, true, JSON.stringify(builtinDone))
	assert.equal(builtinDone.reply.text, "Approved report read.")
	assert.deepEqual(await post(worker, "/custom-builtins", builtinTurn), builtinDone)
	assert.equal(await countWorkspaceCalls(), 1)

	for (const [name, provider, modelId, text] of [
		["pi", "anthropic", "claude-sonnet-4-6", "Installed Pi reply."],
		["deepseek", "deepseek", "deepseek-v4.1-flash", "Installed DeepSeek reply."],
		["deepseek-host", "deepseek", "deepseek-v4.1-flash", "Installed DeepSeek reply."],
		["deepseek-custody", "deepseek", "deepseek-v4.1-flash", "Installed DeepSeek reply."],
		["opencode", "anthropic", "claude-sonnet-4-6", "Installed OpenCode reply."],
	]) {
		const outcome = await post(worker, `/${name}`, {
			operationId: turnOperationId(1),
			turn: 1,
			provider,
			modelId,
			system: null,
			text: "Confirm the installed harness responds.",
			...(name === "opencode" ? { effort: "low" } : {}),
			...(name === "deepseek-custody" ? { modelCredentialId: "customer-vault/model-key" } : {}),
			systemContext: hostWorkspacePrompt,
			unpublishedOperationIds: [],
		})
		assert.equal(outcome.ok, true, JSON.stringify(outcome))
		assert.equal(outcome.reply.text, text)
		assert.equal(outcome.reply.input_tokens, 19)
		assert.equal(outcome.reply.output_tokens, 7)
		const receipt = await (
			await worker.dispatchFetch(`http://standalone.test/${name}/receipt`)
		).json()
		assert.equal(receipt.admission.session_id, `host/${name}`)
		assert.equal(receipt.settlement.session_id, `host/${name}`)
		assert.equal(receipt.admission.provider, provider)
		assert.deepEqual(
			Schema.decodeUnknownSync(Schema.fromJsonString(ModelPricingSnapshot))(
				receipt.admission.pricing_json,
			),
			JSON.parse(receipt.admission.pricing_json),
		)
		assert.equal(receipt.settlement.request_id, receipt.admission.request_id)
		assert.equal(receipt.settlement.input_tokens, 19)
		assert.equal(receipt.settlement.output_tokens, 7)
	}

	const piTurn = {
		...turn,
		operationId: turnOperationId(2),
		turn: 2,
		provider: "anthropic",
		modelId: "claude-sonnet-4-6",
		text: piPausePrompt,
	}
	let piOutcome = await post(worker, "/pi", piTurn)
	const reported = new Set()
	let lastPause = ""
	for (const { segment, city, forecast } of [
		{ segment: 1, city: "Vancouver", forecast: "sunny" },
		{ segment: 2, city: "Toronto", forecast: "cloudy" },
	]) {
		assert.equal(piOutcome.ok, "paused", JSON.stringify(piOutcome))
		assert.equal(piOutcome.calls.length, 1)
		assert.deepEqual(piOutcome.calls[0].input, { city })
		const events = piOutcome.tool_events
		assert.ok(
			events.every((event) => !reported.has(event.tool_use_id)),
			JSON.stringify(piOutcome),
		)
		assert.equal(
			events.filter((event) => event.type === "tool_use" && event.name === "read_host_note").length,
			1,
		)
		for (const event of events) reported.add(event.tool_use_id)
		lastPause = piOutcome.calls[0].tool_use_id
		const pause = { operationId: piTurn.operationId, pause: lastPause, segment }
		const pauseUsage = await post(worker, "/pi/pause", pause)
		assert.equal(pauseUsage.input_tokens, 38)
		assert.equal(pauseUsage.output_tokens, 14)
		await worker.dispose()
		worker = startWorker()
		assert.deepEqual(await post(worker, "/pi/pause", pause), pauseUsage)
		assert.equal(
			await post(worker, "/pi/answer", {
				id: lastPause,
				answer: { ...answer, text: `Weather receipt for ${city} is ${forecast}.` },
			}),
			"delivered",
		)
		piOutcome = await post(worker, "/pi/recover", {
			operationId: piTurn.operationId,
			segment: segment + 1,
		})
	}
	assert.equal(piOutcome.ok, true, JSON.stringify(piOutcome))
	assert.equal(piOutcome.reply.text, "Pi resumed both tool calls.")
	assert.equal(piOutcome.reply.input_tokens, 19)
	assert.equal(piOutcome.reply.output_tokens, 7)
	assert.deepEqual(piOutcome.tool_events, [
		{
			type: "tool_result",
			tool_use_id: lastPause,
			content: [{ type: "text", text: "Weather receipt for Toronto is cloudy." }],
			is_error: false,
		},
	])
	assert.deepEqual(
		await post(worker, "/pi/recover", { operationId: piTurn.operationId, segment: 3 }),
		piOutcome,
	)

	const deepSeekTurn = {
		operationId: turnOperationId(2),
		turn: 2,
		provider: "deepseek",
		modelId: "deepseek-v4.1-flash",
		system: null,
		text: "Continue the installed DeepSeek session.",
		systemContext: hostWorkspacePrompt,
		unpublishedOperationIds: [],
	}
	for (const { path, provider, modelId } of [
		{ path: "/deepseek-rejected-direct", provider: "deepseek", modelId: "deepseek-v4.1-flash" },
		{ path: "/deepseek-rejected-routed", provider: "openrouter", modelId: "openrouter/deepseek/deepseek-v4-flash" },
	]) {
		const request = { ...deepSeekTurn, provider, modelId, text: credentialPrompt }
		const before = deepSeekRequests
		const rejected = await post(worker, path, request)
		assert.equal(rejected.ok, false, JSON.stringify(rejected))
		assert.equal(rejected.error?.error_type, "model_credential_rejected")
		assert.match(rejected.error?.message, /Choose an active credential/u)
		assert.ok(!JSON.stringify(rejected).includes(privateProviderError))
		assert.equal(await post(worker, path + "/model-admissions", {}), 1)
		const { admission, settlement } = await post(worker, path + "/receipt", {})
		assert.equal(settlement.request_id, admission.request_id)
		assert.equal(settlement.usage_known, false)
		assert.deepEqual(await post(worker, path + "/recover", { operationId: request.operationId }), rejected)
		assert.equal(deepSeekRequests, before + 1)
	}
	assert.equal(custodiedDeepSeekRequests, 1)
	assert.deepEqual(await post(worker, "/deepseek-custody/revoke", {}), { ok: true })
	await worker.dispose()
	worker = startWorker()
	const refused = await post(worker, "/deepseek-custody", {
		...deepSeekTurn,
		modelCredentialId: "customer-vault/model-key",
	})
	assert.equal(refused.error?.error_type, "model_credential_unavailable", JSON.stringify(refused))
	assert.equal(custodiedDeepSeekRequests, 1)

	const incompatible = { ...deepSeekTurn, modelId: "deepseek-v4-pro" }
	const requestsBeforeChange = deepSeekRequests
	for (const storage of ["warm", "restarted", "legacy"]) {
		if (storage === "legacy") {
			assert.deepEqual(await post(worker, "/deepseek/restore-legacy-binding", {}), { ok: true })
		}
		if (storage !== "warm") {
			await worker.dispose()
			worker = startWorker()
		}
		const rejected = await post(worker, "/deepseek", incompatible)
		assert.equal(
			rejected.error?.error_type,
			"harness_model_mismatch",
			`${storage}: ${JSON.stringify(rejected)}`,
		)
		assert.equal(deepSeekRequests, requestsBeforeChange)
	}
	const continued = await post(worker, "/deepseek", { ...deepSeekTurn, effort: "xhigh" })
	assert.equal(continued.reply?.text, "Installed DeepSeek reply.", JSON.stringify(continued))
	assert.equal(continued.reply?.thinking, "Read the installed DeepSeek prompt.")
	assert.equal(deepSeekRequests, requestsBeforeChange + 1)
	const defaultEffort = await post(worker, "/deepseek", {
		...deepSeekTurn, operationId: turnOperationId(3), turn: 3,
	})
	assert.equal(defaultEffort.reply?.text, "Installed DeepSeek reply.")
	assert.equal(defaultEffort.reply?.thinking, null)
	assert.equal(deepSeekRequests, requestsBeforeChange + 2)
	assert.deepEqual(deepSeekEfforts.slice(-2), ["max", "high"])
	const deepSeekVision = {
		...deepSeekTurn,
		operationId: turnOperationId(1),
		turn: 1,
		modelId: "deepseek-flash",
		text: deepSeekImagePrompt,
		images: Array.from({ length: 10 }, () => deepSeekImage),
	}
	const deepSeekBeforeImages = deepSeekRequests
	const vision = await post(worker, "/deepseek-vision", deepSeekVision)
	assert.equal(vision.reply?.text, "Installed DeepSeek reply.", JSON.stringify(vision))
	const routedVision = await post(worker, "/deepseek-vision-routed", {
		...deepSeekVision, provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash",
	})
	assert.equal(routedVision.reply?.text, "Installed DeepSeek reply.", JSON.stringify(routedVision))
	const textOnly = await post(worker, "/deepseek-vision-text-only", {
		...deepSeekVision, modelId: "deepseek-v4-pro",
	})
	assert.equal(textOnly.error?.error_type, "image_input_unsupported")
	const missingBinding = await post(worker, "/deepseek-no-images", deepSeekVision)
	assert.equal(missingBinding.error?.error_type, "image_input_unsupported")
	assert.equal(deepSeekRequests, deepSeekBeforeImages + 2)
	assert.deepEqual(deepSeekImageRequests, [deepSeekImageRequests[0], deepSeekImageRequests[0]])
	await worker.dispose()
	worker = startWorker()
	assert.deepEqual(await post(worker, "/deepseek-vision/recover", { operationId: deepSeekVision.operationId }), vision)
	assert.equal(deepSeekRequests, deepSeekBeforeImages + 2)
	const { images: _images, ...textTurn } = deepSeekVision
	const afterVisionRestart = await post(worker, "/deepseek-vision", {
		...textTurn, operationId: turnOperationId(2), turn: 2, text: "Recall the attached image after restart.",
	})
	assert.equal(afterVisionRestart.reply?.text, "Installed DeepSeek reply.", JSON.stringify(afterVisionRestart))
	assert.equal(deepSeekRequests, deepSeekBeforeImages + 3)
	assert.equal(deepSeekImageRequests.length, 3)
	assert.deepEqual(deepSeekImageRequests.at(-1), deepSeekImageRequests[0])
	const badImage = {
		...deepSeekVision, operationId: turnOperationId(3), turn: 3,
		images: [{ ...deepSeekImage, media_type: "image/gif" }],
	}
	const invalidImage = await post(worker, "/deepseek-vision", badImage)
	assert.equal(invalidImage.error?.error_type, "invalid_image")
	assert.equal(invalidImage.error?.terminal, false)
	assert.equal(deepSeekRequests, deepSeekBeforeImages + 3)
	await worker.dispose()
	worker = startWorker()
	assert.deepEqual(await post(worker, "/deepseek-vision/recover", { operationId: badImage.operationId }), invalidImage)
	assert.deepEqual(await post(worker, "/deepseek-vision", badImage), invalidImage)
	assert.equal(deepSeekRequests, deepSeekBeforeImages + 3)
	const afterInvalidImage = await post(worker, "/deepseek-vision", {
		...textTurn, operationId: turnOperationId(4), turn: 4, text: "Continue after rejecting an image.",
	})
	assert.equal(afterInvalidImage.reply?.text, "Installed DeepSeek reply.", JSON.stringify(afterInvalidImage))
	assert.equal(deepSeekRequests, deepSeekBeforeImages + 4)
	await worker.dispose()
	worker = startWorker(previousScript)
	assert.deepEqual(
		await post(worker, "/deepseek-vision/recover", { operationId: turnOperationId(4) }),
		afterInvalidImage,
	)
	assert.equal(deepSeekRequests, deepSeekBeforeImages + 4)
	await worker.dispose()
	worker = startWorker()
	assert.deepEqual(openCodeEfforts, ["low"])
	const openCodeTurn = {
		operationId: turnOperationId(2),
		turn: 2,
		provider: "anthropic",
		modelId: "claude-sonnet-4-6",
		effort: "high",
		system: null,
		text: openCodeImagePrompt,
		images: [{ media_type: "image/png", data: png }],
		systemContext: hostWorkspacePrompt,
		unpublishedOperationIds: [],
	}
	const oversized = await post(worker, "/opencode", {
		...openCodeTurn,
		images: [{ media_type: "image/png", data: png.repeat(16_000) }],
	})
	assert.equal(oversized.error?.error_type, "images_too_large")
	assert.deepEqual(openCodeEfforts, ["low"])

	const nextOpenCode = await post(worker, "/opencode", openCodeTurn)
	assert.equal(nextOpenCode.reply?.text, "Installed OpenCode reply.", JSON.stringify(nextOpenCode))
	assert.deepEqual(openCodeEfforts, ["low", "high"])
	expectOpenCodeImage(openCodeMessages.at(-1))

	await worker.dispose()
	worker = startWorker()
	const afterOpenCodeImage = await post(worker, "/opencode", {
		operationId: turnOperationId(3),
		turn: 3,
		provider: "anthropic",
		modelId: "claude-sonnet-4-6",
		system: null,
		text: "Recall the OpenCode attachment after a restart.",
		systemContext: hostWorkspacePrompt,
		unpublishedOperationIds: [],
	})
	assert.equal(
		afterOpenCodeImage.reply?.text,
		"Installed OpenCode reply.",
		JSON.stringify(afterOpenCodeImage),
	)
	expectOpenCodeImage(openCodeMessages.at(-1))

	const imageOnly = await post(worker, "/opencode", {
		...openCodeTurn,
		operationId: turnOperationId(4),
		turn: 4,
		text: "",
	})
	assert.equal(imageOnly.reply?.text, "Installed OpenCode reply.", JSON.stringify(imageOnly))
	const lastUser = openCodeMessages.at(-1).findLast(({ role }) => role === "user")
	assert.deepEqual(
		lastUser.content.filter(({ type }) => type === "image").map(({ source }) => source),
		[{ type: "base64", media_type: "image/png", data: png }],
	)

	const reasoningTurn = {
		...openCodeTurn,
		operationId: turnOperationId(5),
		turn: 5,
		text: openCodeReasoningPrompt,
		images: undefined,
	}
	const reasoned = await post(worker, "/opencode", reasoningTurn)
	assert.equal(reasoned.reply?.thinking, openCodeThinking, JSON.stringify(reasoned))
	const reasoningDispatches = openCodeEfforts.length
	await worker.dispose()
	worker = startWorker()
	assert.deepEqual(await post(worker, "/opencode/recover", { operationId: reasoningTurn.operationId }), reasoned)
	assert.equal(openCodeEfforts.length, reasoningDispatches)
	const plainAfterReasoning = await post(worker, "/opencode", {
		...reasoningTurn, operationId: turnOperationId(6), turn: 6, text: "Reply normally.",
	})
	assert.equal(plainAfterReasoning.reply?.thinking, null, JSON.stringify(plainAfterReasoning))
	const restart = async (version) => {
		await worker.dispose()
		worker = startWorker(version === "previous" ? previousScript : script)
	}
	const send = (path, body) => post(worker, path, body)
	const toolGaps = await conformance.tools.verify(send, restart)
	const approvalGaps = await conformance.approvals.verify(send, restart)
	assert.deepEqual(
		[...toolGaps, ...approvalGaps].sort(),
		knownGaps.map(({ harness, capability }) => `${harness}.${capability}`).sort(),
		"The executed conformance gaps changed.",
	)
	await conformance.limits.verify(send, restart)
	await verifyNativeStepReceipts({
		dispatch: (path, options) => worker.dispatchFetch("http://standalone.test" + path, options),
		send,
		restart,
	})
	await verifyOpenCodeReceipt(worker)
} finally {
	await worker?.dispose()
	await rm(directory, { recursive: true, force: true })
}
await verifyStarter({
	compatibilityDate,
	directory: await mkdtemp(join(tmpdir(), "cloudflare-harness-starter-")),
})

await verifySessionWorker()

process.stdout.write(
	"Installed tarball passed both starters, BYOH restart and replay, and metered Pi, DeepSeek, and OpenCode turns.\n",
)
