import assert from "node:assert/strict"
import { modelResponse } from "../messages.mjs"
import { conformancePath, durableHarnesses } from "./fixture.mjs"
import { conformanceTurn, messageText, modelHistory } from "./in-do.mjs"

const ownerResult = "Owner supplied the held report."
const denial = "The owner declined this report."
const read = { name: "read", input: { path: "/report" } }
const external = { name: "read_owner_report", input: { path: "/report" } }
const approve = { type: "confirmation", allow: true, deny_message: "" }
const deny = { type: "confirmation", allow: false, deny_message: denial }
const supply = { type: "result", text: ownerResult, is_error: false }
const unattended = { approvals: "refuse", custom_tools: "refuse" }
const fixtureImage = {
	media_type: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGOQDD1BEmIY1TCqYfhqAAAf1jYQ+DKwBwAAAABJRU5ErkJggg==",
}

const cases = [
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
	...[
		{ id: "held-image-result", isError: false },
		{ id: "held-image-error", isError: true },
	].map(({ id, isError }) => ({
		id,
		harness: "opencode",
		tool: external,
		answer: { ...supply, is_error: isError, images: [fixtureImage] },
		executions: 0,
		result: /Owner supplied the held report\./u,
		isError,
		image: true,
	})),
	{
		id: "unattended-approval",
		tool: read,
		executions: 0,
		result: /approval.*(?:automation|unattended)/iu,
		isError: true,
		gap: "unattendedApprovalToolEvent",
	},
	{
		id: "unattended-result",
		tool: external,
		executions: 0,
		result: /result.*(?:automation|unattended)/iu,
		isError: true,
		gap: "unattendedResultToolEvent",
	},
]

const prompt = ({ id }) => `Run the approval fixture ${id}.`
const replyText = ({ id }) => `Finished the approval fixture ${id}.`
const modelToolId = ({ id }) => `toolu_approval_${id.replaceAll("-", "_")}`
const originalToolId = (scenario) =>
	scenario.id === "held-image-error"
		? modelToolId(scenario).replace("_approval_", ".approval.")
		: modelToolId(scenario)
const toolConfig = (scenario) => ({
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

const checkTerminal = (outcome, scenario, wire, label) => {
	assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`)
	assert.equal(outcome.reply.text, replyText(scenario), label)
	assert.equal(wire.length, 2, label)
	const { uses, results } = modelHistory(wire[1])
	assert.deepEqual(
		uses.map(({ id, name, input }) => ({ id, name, input })),
		[{ id: modelToolId(scenario), ...scenario.tool }],
		label,
	)
	assert.equal(results.length, 1, label)
	assert.equal(results[0].tool_use_id, modelToolId(scenario), label)
	assert.equal(results[0].is_error ?? false, scenario.isError ?? false, label)
	assert.match(JSON.stringify(results[0].content), scenario.result, label)
	if (scenario.image) {
		assert.equal(
			wire[1].metadata,
			undefined,
			`${label}: provider request included private metadata`,
		)
		assert.deepEqual(
			results[0].content,
			[
				{ type: "text", text: ownerResult },
				{ type: "image", source: { type: "base64", ...fixtureImage } },
			],
			label,
		)
	}
}

const hasBlockedToolEvent = (outcome, scenario, label) => {
	const events = outcome.tool_events ?? []
	if (events.length === 0) {
		return false
	}
	assert.equal(events.length, 2, label)
	const [use, result] = events
	assert.equal(use.type, "tool_use", label)
	assert.equal(use.name, scenario.tool.name, label)
	assert.deepEqual(use.input, scenario.tool.input, label)
	assert.equal(result.type, "tool_result", label)
	assert.equal(result.tool_use_id, use.tool_use_id, label)
	assert.equal(result.is_error, true, label)
	assert.equal(result.rejected, "blocked", label)
	assert.match(JSON.stringify(result.content), scenario.result, label)
	return true
}

const key = (harness, scenario) => `${harness}.${scenario.id}`

export const makeApprovalConformance = () => {
	const observed = new Map()
	const transcript = (harness, scenario) => observed.get(key(harness, scenario)) ?? []
	return {
		fetch: (harness, request) =>
			modelResponse(request, (payload) => {
				const prompts = messageText(payload.messages, "user")
				const scenario = cases.find((candidate) => prompts.includes(prompt(candidate)))
				assert.ok(scenario, `Unknown approval request for ${harness}.`)
				const wire = transcript(harness, scenario)
				wire.push(payload)
				observed.set(key(harness, scenario), wire)
				if (wire.length === 1) {
					assert.ok(payload.tools.some(({ name }) => name === scenario.tool.name))
					return { id: originalToolId(scenario), ...scenario.tool }
				}
				assert.equal(wire.length, 2, key(harness, scenario))
				return replyText(scenario)
			}),
		verify: async (post, restart) => {
			const parked = []
			const finished = []
			const gaps = []
			for (const harness of durableHarnesses) {
				for (const scenario of cases) {
					if (scenario.harness !== undefined && scenario.harness !== harness) {
						continue
					}
					const path = conformancePath(harness, scenario.id)
					const label = key(harness, scenario)
					const turn = { ...conformanceTurn(harness, 1, prompt(scenario)), ...toolConfig(scenario) }
					const wire = () => transcript(harness, scenario)
					const executions = () => post(`${path}/workspace-count`, {})
					const outcome = await post(path, turn)
					assert.equal(await executions(), 0, label)
					if (scenario.answer === undefined) {
						checkTerminal(outcome, scenario, wire(), label)
						if (!hasBlockedToolEvent(outcome, scenario, label)) {
							gaps.push(`${harness}.${scenario.gap}`)
						}
						finished.push({ path, label, turn, scenario, outcome, wire, executions })
						continue
					}
					assert.equal(outcome.ok, "paused", `${label}: ${JSON.stringify(outcome)}`)
					assert.equal(wire().length, 1, label)
					assert.equal(outcome.calls.length, 1, label)
					const [call] = outcome.calls
					assert.equal(call.name, scenario.tool.name, label)
					assert.equal(call.awaits, scenario.answer.type, label)
					assert.deepEqual(call.input, scenario.tool.input, label)
					if (scenario.tool === read) {
						assert.equal(call.mcp_server_name, "builtin", label)
					}
					parked.push({ path, label, turn, scenario, outcome, call, wire, executions })
				}
			}

			await restart()
			for (const { path, label, turn, scenario, outcome, call, wire, executions } of parked) {
				const recover = { operationId: turn.operationId }
				const paused = await post(`${path}/recover`, recover)
				assert.equal(paused.ok, "paused", label)
				assert.deepEqual(paused.calls, outcome.calls, label)
				assert.equal(wire().length, 1, label)
				assert.equal(await executions(), 0, label)
				await post(`${path}/pause`, { ...recover, pause: call.tool_use_id, segment: 1 })
				assert.equal(
					await post(`${path}/answer`, { id: call.tool_use_id, answer: scenario.answer }),
					"delivered",
					label,
				)
				if (scenario.image) {
					await restart()
				}
				const terminal = await post(`${path}/recover`, { ...recover, segment: 2 })
				checkTerminal(terminal, scenario, wire(), label)
				const [result, ...duplicateResults] = (terminal.tool_events ?? []).filter(
					(event) => event.type === "tool_result" && event.tool_use_id === call.tool_use_id,
				)
				// Hosts own the event for a result they supply. Pi can also return
				// a copy in tool_events. Confirmations produce a harness result.
				if (scenario.answer.type === "confirmation") {
					assert.ok(result, label)
				}
				assert.equal(duplicateResults.length, 0, label)
				if (result !== undefined) {
					assert.equal(result.is_error, scenario.isError ?? false, label)
					assert.match(JSON.stringify(result.content), scenario.result, label)
					if (scenario.answer === deny) {
						assert.equal(result.rejected, "blocked", label)
					}
				}
				assert.equal(await executions(), scenario.executions, label)
				finished.push({
					path,
					label,
					turn,
					scenario,
					outcome: terminal,
					wire,
					executions,
					segment: 2,
				})
			}

			await restart()
			for (const { path, label, turn, scenario, outcome, wire, executions, segment } of finished) {
				const replay = await post(`${path}/recover`, { operationId: turn.operationId, segment })
				assert.deepEqual(replay, outcome, label)
				assert.equal(wire().length, 2, label)
				assert.equal(await executions(), scenario.executions, label)
				process.stdout.write(`Durable approval conformance ${label} passed.\n`)
			}
			return gaps
		},
	}
}
