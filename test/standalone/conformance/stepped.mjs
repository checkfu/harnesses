import assert from "node:assert/strict"
import {
	MAX_TOOL_CALLS_PER_TURN as limit,
	harnessCapabilities,
	turnOperationId,
} from "@checkfu/harnesses/session-protocol"
import { modelResponse } from "../messages.mjs"
import { conformancePath, steppedHarnesses } from "./fixture.mjs"
import { hostNoteResult } from "./host-tool-result.ts"

const initialPrompt = "Read the Vancouver and Toronto host notes."
const followUpPrompt = "Continue using those host notes."
const completed = "Both host notes were read."
const followUp = "Continued with the same host notes."
const fixtureThinking = "Checked the host notes before replying."
const fixtureImage = {
	media_type: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
}
const ownerResult = "Owner supplied the held report."
const denial = "The owner declined this report."
const read = { name: "read", input: { path: "/report" } }
const external = { name: "read_owner_report", input: { path: "/report" } }
const approve = { type: "confirmation", allow: true, deny_message: "" }
const deny = { type: "confirmation", allow: false, deny_message: denial }
const supply = { type: "result", text: ownerResult, is_error: false }
const unattended = { approvals: "refuse", custom_tools: "refuse" }

const approvalCases = [
	{ id: "approve", tool: read, answer: approve, executions: 1, result: /Report read\./u },
	{
		id: "deny",
		tool: read,
		answer: deny,
		executions: 0,
		result: /The owner declined this report\./u,
		isError: true,
	},
	{
		id: "held-result",
		tool: external,
		answer: supply,
		executions: 0,
		result: /Owner supplied the held report\./u,
	},
	{
		id: "unattended-approval",
		tool: read,
		executions: 0,
		result: /approval.*(?:automation|unattended)/iu,
		isError: true,
	},
	{
		id: "unattended-result",
		tool: external,
		executions: 0,
		result: /result.*(?:automation|unattended)/iu,
		isError: true,
	},
]

const approvalPrompt = ({ id }) => `Run the stepped approval fixture ${id}.`
const approvalReply = ({ id }) => `Finished the stepped approval fixture ${id}.`
const limitPrompt = (id) => `Run the stepped tool limit fixture ${id}.`
const limitReply = "Finished the stepped limit fixture."
const imagePrompt = "Inspect the attached stepped fixture image."
const imageReply = "Inspected the stepped fixture image."

const steppedTurn = (harness, number, text) => {
	switch (harness) {
		case "custom":
			return {
				harness,
				operationId: turnOperationId(number),
				turn: number,
				provider: "custom",
				modelId: "conformance",
				system: null,
				text,
				unpublishedOperationIds: [],
			}
		case "codex":
			return {
				harness,
				operationId: turnOperationId(number),
				turn: number,
				provider: "openai",
				modelId: "gpt-5.4",
				system: null,
				text,
				unpublishedOperationIds: [],
			}
		case "claude-code":
			return {
				harness,
				operationId: turnOperationId(number),
				turn: number,
				provider: "anthropic",
				modelId: "claude-sonnet-4-6",
				system: null,
				text,
				unpublishedOperationIds: [],
			}
		case "antigravity":
		case "grok-build":
			return {
				harness,
				operationId: turnOperationId(number),
				turn: number,
				provider: "openrouter",
				modelId: "openrouter/deepseek/deepseek-v4-flash",
				system: null,
				text,
				unpublishedOperationIds: [],
			}
		default:
			throw new Error(`Unexpected stepped harness ${harness}.`)
	}
}

const approvalToolConfig = (scenario) => ({
	...(scenario.tool === read
		? { builtins: { tools: { read: { policy: "always_ask" }, write: { enabled: false } } } }
		: {
				tools: JSON.stringify([
					{
						type: "custom",
						name: external.name,
						description: "Read a report supplied by the owner.",
						input_schema: {
							type: "object",
							properties: { path: { type: "string" } },
							required: ["path"],
						},
					},
				]),
			}),
	...(scenario.answer === undefined ? { unattended } : {}),
})

const findDeclaredToolName = (harness, payload, logicalName) => {
	const tools = payload.tools ?? []
	if (harness === "claude-code") {
		const found = tools.find(
			(tool) => tool.name === `mcp__checkfu__${logicalName}` || tool.name?.includes(logicalName),
		)
		assert.ok(found, `Missing Claude tool ${logicalName} in ${JSON.stringify(tools)}`)
		return found.name
	}
	if (harness === "codex") {
		const found = tools.find(
			(tool) => tool.name === logicalName || tool.name?.includes(logicalName),
		)
		assert.ok(found, `Missing Codex tool ${logicalName} in ${JSON.stringify(tools)}`)
		return found.name
	}
	if (harness === "antigravity") {
		const found = tools.find(
			(tool) =>
				tool.function?.name === `mcp_checkfu_${logicalName}` ||
				tool.function?.name?.includes(logicalName),
		)
		assert.ok(found, `Missing Antigravity tool ${logicalName} in ${JSON.stringify(tools)}`)
		return found.function.name
	}
	return logicalName
}

const openAiResponsesSse = (payload, answer, thinking) => {
	const output = []
	if (thinking !== undefined) {
		output.push({
			type: "reasoning",
			id: "rs_conformance",
			summary: [{ type: "summary_text", text: thinking }],
		})
	}
	if (typeof answer === "string") {
		output.push({
			type: "message",
			id: "msg_conformance",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: answer }],
		})
	} else {
		const calls = Array.isArray(answer) ? answer : [answer]
		for (const call of calls) {
			output.push({
				type: "function_call",
				id: `fc_${call.id}`,
				call_id: call.id,
				name: findDeclaredToolName("codex", payload, call.name),
				arguments: JSON.stringify(call.input),
			})
		}
	}
	const frames = [
		...output.flatMap((item) => [
			{ type: "response.output_item.added", item },
			{ type: "response.output_item.done", item },
		]),
		{
			type: "response.completed",
			response: {
				id: "resp_conformance",
				status: "completed",
				output,
				usage: { input_tokens: 19, output_tokens: 7 },
			},
		},
	]
	return new Response(
		frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	)
}

const frame = (value) => `data: ${JSON.stringify(value)}\n\n`

const chatCompletionsSse = (harness, payload, answer, thinking) => {
	const chunks = []
	if (thinking !== undefined) {
		chunks.push(
			frame({ choices: [{ index: 0, delta: { reasoning: thinking }, finish_reason: null }] }),
		)
	}
	if (typeof answer === "string") {
		chunks.push(
			frame({ choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] }),
			frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
		)
	} else {
		const isGrok = harness === "grok-build"
		const fnName = isGrok
			? "CallMcpTool"
			: findDeclaredToolName("antigravity", payload, answer.name)
		const fnArgs = isGrok
			? JSON.stringify({ tool_name: answer.name, arguments: answer.input })
			: JSON.stringify(answer.input)
		chunks.push(
			frame({
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: answer.id,
									type: "function",
									function: { name: fnName, arguments: fnArgs },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			frame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
		)
	}
	chunks.push(
		frame({ choices: [], usage: { prompt_tokens: 19, completion_tokens: 7 } }),
		"data: [DONE]\n\n",
	)
	return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } })
}

const respondForHarness = async (harness, request, decide) => {
	if (harness === "custom") {
		const payload = await request.json()
		const { answer } = decide(payload)
		return Response.json(
			typeof answer === "string"
				? { version: 1, type: "reply", text: answer }
				: {
						version: 1,
						type: "tool_call",
						id: answer.id,
						name: answer.name,
						arguments: answer.input,
					},
		)
	}
	if (harness === "claude-code") {
		const payload = await request.clone().json()
		const { answer, thinking } = decide(payload)
		const formatted =
			typeof answer === "string"
				? answer
				: Array.isArray(answer)
					? answer.map((call) => ({
							...call,
							name: findDeclaredToolName("claude-code", payload, call.name),
						}))
					: { ...answer, name: findDeclaredToolName("claude-code", payload, answer.name) }
		return modelResponse(request, () => formatted, thinking)
	}
	const payload = await request.json()
	const { answer, thinking } = decide(payload)
	if (harness === "codex") {
		return openAiResponsesSse(payload, answer, thinking)
	}
	return chatCompletionsSse(harness, payload, answer, thinking)
}

const wireContainsToolHistory = (harness, payload) => {
	const raw = JSON.stringify(payload)
	return raw.includes(hostNoteResult("Vancouver")) || raw.includes(hostNoteResult("Toronto"))
}

const wireContainsImage = (payload) => JSON.stringify(payload).includes(fixtureImage.data)

export const makeSteppedConformance = () => {
	const toolsRequests = new Map(steppedHarnesses.map((harness) => [harness, []]))
	const approvalRequests = new Map()
	const limitRequests = new Map()

	const fetch = (suite, harness, request) => {
		if (suite === "tools") {
			return respondForHarness(harness, request, (payload) => {
				const seen = toolsRequests.get(harness)
				assert.ok(seen, `Unexpected stepped tools request for ${harness}.`)
				seen.push(payload)
				const raw = JSON.stringify(payload)
				if (raw.includes(imagePrompt)) {
					return { answer: imageReply }
				}
				if (raw.includes(followUpPrompt)) {
					return { answer: followUp }
				}
				if (
					harnessCapabilities[harness].parallelTools === true &&
					!raw.includes(hostNoteResult("Vancouver")) &&
					!raw.includes(hostNoteResult("Toronto"))
				) {
					return {
						answer: [
							{
								id: "call_stepped_vancouver",
								name: "read_host_note",
								input: { note: "Vancouver" },
							},
							{
								id: "call_stepped_toronto",
								name: "read_host_note",
								input: { note: "Toronto" },
							},
						],
					}
				}
				if (!raw.includes(hostNoteResult("Vancouver"))) {
					return {
						answer: {
							id: "call_stepped_vancouver",
							name: "read_host_note",
							input: { note: "Vancouver" },
						},
					}
				}
				if (!raw.includes(hostNoteResult("Toronto"))) {
					return {
						answer: {
							id: "call_stepped_toronto",
							name: "read_host_note",
							input: { note: "Toronto" },
						},
					}
				}
				return { answer: completed, thinking: fixtureThinking }
			})
		}
		if (suite === "approvals") {
			return respondForHarness(harness, request, (payload) => {
				const raw = JSON.stringify(payload)
				const scenario = approvalCases.find((candidate) => raw.includes(approvalPrompt(candidate)))
				assert.ok(scenario, `Unknown stepped approval request for ${harness}.`)
				const key = `${harness}.${scenario.id}`
				const seen = approvalRequests.get(key) ?? []
				seen.push(payload)
				approvalRequests.set(key, seen)
				if (seen.length === 1) {
					return {
						answer: { id: `call_approval_${scenario.id.replaceAll("-", "_")}`, ...scenario.tool },
					}
				}
				return { answer: approvalReply(scenario) }
			})
		}
		return respondForHarness(harness, request, (payload) => {
			const raw = JSON.stringify(payload)
			const id = raw.includes(limitPrompt("overflow"))
				? "overflow"
				: raw.includes(limitPrompt("exact"))
					? "exact"
					: undefined
			assert.ok(id !== undefined, `Unknown stepped limit request for ${harness}.`)
			const key = `${harness}.${id}`
			const seen = limitRequests.get(key) ?? []
			seen.push(payload)
			limitRequests.set(key, seen)
			const max = id === "overflow" ? limit + 1 : limit
			if (seen.length <= max) {
				return {
					answer:
						harness === "custom"
							? { id: `call_limit_${seen.length}`, name: "read", input: { path: "/report" } }
							: {
									id: `call_limit_${seen.length}`,
									name: "read_host_note",
									input: { note: "Vancouver" },
								},
				}
			}
			return { answer: limitReply }
		})
	}

	const verify = async (post, restart) => {
		let passed = 0
		const gaps = []

		// 1. Tools + reasoning + cross-turn history + images capability alignment
		const toolEventsByHarness = new Map()
		for (const harness of steppedHarnesses) {
			const path = conformancePath(harness)
			const reply = await post(path, steppedTurn(harness, 1, initialPrompt))
			assert.equal(reply.ok, true, `${harness}: ${JSON.stringify(reply)}`)
			assert.equal(reply.reply?.text, completed, harness)
			if (harness === "antigravity" || harness === "grok-build") {
				const requests = toolsRequests.get(harness)
				assert.ok(requests?.length > 0, harness)
				for (const body of requests) {
					// This fixture uses a synthesized model with the 16,384-token limit.
					assert.equal(body.max_completion_tokens, 16_384, harness)
					assert.equal(body.max_tokens, undefined, harness)
				}
			}
			const measuredThinking = reply.reply?.thinking === fixtureThinking
			assert.equal(
				measuredThinking,
				harnessCapabilities[harness].reasoningText,
				`${harness}.reasoningText`,
			)
			const uses = (reply.tool_events ?? []).filter(({ type }) => type === "tool_use")
			const results = (reply.tool_events ?? []).filter(({ type }) => type === "tool_result")
			assert.equal(uses.length, 2, harness)
			assert.equal(results.length, 2, harness)
			const events = await post(`${path}/conformance-tool-events`, {})
			assert.equal(events.length, 4, harness)
			toolEventsByHarness.set(harness, events)
			passed++
		}

		await restart()

		for (const harness of steppedHarnesses) {
			const path = conformancePath(harness)
			const reply = await post(path, {
				...steppedTurn(harness, 2, followUpPrompt),
				published: [{ turn: 1, user: initialPrompt, assistant: completed }],
			})
			assert.equal(reply.ok, true, `${harness}: ${JSON.stringify(reply)}`)
			assert.equal(reply.reply?.text, followUp, harness)
			const followUpWire = toolsRequests.get(harness).at(-1)
			assert.ok(JSON.stringify(followUpWire).includes(initialPrompt), harness)
			assert.ok(JSON.stringify(followUpWire).includes(completed), harness)
			const events = toolEventsByHarness.get(harness)
			const measured = {
				crossTurnToolHistory: wireContainsToolHistory(harness, followUpWire),
				parallelTools: events[1].phase === "started",
			}
			for (const [capability, supported] of Object.entries(measured)) {
				assert.equal(
					supported,
					harnessCapabilities[harness][capability],
					`${harness}.${capability}`,
				)
			}
			passed++

			// Verify user image acceptance aligns with harnessCapabilities[harness].images.user
			const imageTurn = await post(path, {
				...steppedTurn(harness, 3, imagePrompt),
				images: [fixtureImage],
				published: [
					{ turn: 1, user: initialPrompt, assistant: completed },
					{ turn: 2, user: followUpPrompt, assistant: followUp },
				],
			})
			const acceptedImages =
				imageTurn.ok === true &&
				imageTurn.reply?.text === imageReply &&
				wireContainsImage(toolsRequests.get(harness).at(-1))
			assert.equal(
				acceptedImages,
				harnessCapabilities[harness].images.user,
				`${harness}.images.user`,
			)
			passed++
			process.stdout.write(
				`Stepped conformance ${harness}: ${JSON.stringify({ ...measured, userImages: acceptedImages, reasoningText: harnessCapabilities[harness].reasoningText })}\n`,
			)
		}

		// 2. Approvals & custom tools across DO restart
		const parked = []
		const finished = []
		for (const harness of steppedHarnesses) {
			for (const scenario of approvalCases) {
				const path = conformancePath(harness, scenario.id)
				const label = `${harness}.${scenario.id}`
				const turn = {
					...steppedTurn(harness, 1, approvalPrompt(scenario)),
					...approvalToolConfig(scenario),
				}
				const outcome = await post(path, turn)
				assert.equal(await post(`${path}/workspace-count`, {}), 0, label)
				if (scenario.answer === undefined) {
					assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`)
					assert.equal(outcome.reply?.text, approvalReply(scenario), label)
					const [use, result] = outcome.tool_events ?? []
					assert.equal(use?.type, "tool_use", label)
					assert.equal(result?.type, "tool_result", label)
					assert.equal(result?.is_error, true, label)
					assert.equal(result?.rejected, "blocked", label)
					assert.match(JSON.stringify(result.content), scenario.result, label)
					finished.push({ path, label, turn, scenario, outcome })
					passed++
					continue
				}
				assert.equal(outcome.ok, "paused", `${label}: ${JSON.stringify(outcome)}`)
				assert.equal(outcome.calls.length, 1, label)
				const [call] = outcome.calls
				assert.equal(call.name, scenario.tool.name, label)
				assert.equal(call.awaits, scenario.answer.type, label)
				assert.deepEqual(call.input, scenario.tool.input, label)
				parked.push({ path, label, turn, scenario, outcome, call })
			}
		}

		await restart()

		for (const { path, label, turn, scenario, outcome, call } of parked) {
			const recover = { operationId: turn.operationId }
			const paused = await post(`${path}/recover`, recover)
			assert.equal(paused.ok, "paused", label)
			assert.deepEqual(paused.calls, outcome.calls, label)
			await post(`${path}/pause`, { ...recover, pause: call.tool_use_id, segment: 1 })
			assert.equal(
				await post(`${path}/answer`, { id: call.tool_use_id, answer: scenario.answer }),
				"delivered",
				label,
			)
			const terminal = await post(`${path}/recover`, { ...recover, segment: 2 })
			assert.equal(terminal.ok, true, `${label}: ${JSON.stringify(terminal)}`)
			assert.equal(terminal.reply?.text, approvalReply(scenario), label)
			assert.equal(await post(`${path}/workspace-count`, {}), scenario.executions, label)
			const result = (terminal.tool_events ?? []).find(
				(event) => event.type === "tool_result" && event.tool_use_id === call.tool_use_id,
			)
			if (scenario.answer.type === "confirmation") {
				assert.ok(result, label)
			}
			if (result !== undefined) {
				assert.equal(result.is_error, scenario.isError ?? false, label)
				assert.match(JSON.stringify(result.content), scenario.result, label)
			}
			finished.push({ path, label, turn, scenario, outcome: terminal, segment: 2 })
			passed++
		}

		await restart()

		for (const { path, label, turn, outcome, segment } of finished) {
			const replay = await post(`${path}/recover`, { operationId: turn.operationId, segment })
			assert.deepEqual(replay, outcome, label)
			passed++
		}

		// 3. Tool call limit conformance (64 exact vs 65 fail-turn)
		for (const harness of steppedHarnesses) {
			assert.equal(harnessCapabilities[harness].toolCallsPerTurn, limit, harness)
			assert.equal(harnessCapabilities[harness].toolCallOverflow, "fail-turn", harness)

			const exactPath = conformancePath(harness, "limit-exact")
			const exactOutcome = await post(exactPath, steppedTurn(harness, 1, limitPrompt("exact")))
			assert.equal(exactOutcome.ok, true, `${harness}.limit-exact: ${JSON.stringify(exactOutcome)}`)
			assert.equal(exactOutcome.reply?.text, limitReply, `${harness}.limit-exact`)
			assert.equal(await post(`${exactPath}/workspace-count`, {}), limit, `${harness}.limit-exact`)
			passed++

			const overflowPath = conformancePath(harness, "limit-overflow")
			const overflowOutcome = await post(
				overflowPath,
				steppedTurn(harness, 1, limitPrompt("overflow")),
			)
			assert.equal(
				overflowOutcome.ok,
				false,
				`${harness}.limit-overflow: ${JSON.stringify(overflowOutcome)}`,
			)
			assert.equal(overflowOutcome.error?.error_type, "tool_limit", `${harness}.limit-overflow`)
			assert.equal(
				await post(`${overflowPath}/workspace-count`, {}),
				limit,
				`${harness}.limit-overflow`,
			)
			passed++
		}

		return { gaps, passed }
	}

	return { fetch, verify }
}
