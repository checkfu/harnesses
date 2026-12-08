import assert from "node:assert/strict"
import { MAX_TOOL_CALLS_PER_TURN as limit } from "@checkfu/harnesses/session-protocol"
import { modelResponse } from "../messages.mjs"
import { conformancePath, durableHarnesses } from "./fixture.mjs"
import { conformanceTurn, messageText, modelHistory } from "./in-do.mjs"

const report = "Finished reading the report."
const nextPrompt = "Can you do a fresh report after that turn?"
const ownerText = "The owner delivered this report."
const read = (index) => ({ id: `toolu_limit_${index}`, name: "read", input: { path: "/report" } })
const ask = { id: "toolu_limit_confirm", name: "write", input: { path: "/report" } }
const custom = { id: "toolu_limit_result", name: "owner_report", input: {} }
const reads = (size) => Array.from({ length: size }, (_, index) => read(index + 1))
const unattended = { approvals: "refuse", custom_tools: "refuse" }
const refusals = Array.from({ length: limit }, (_, index) => ({
	...(index % 2 === 0 ? ask : custom),
	id: `toolu_limit_refused_${index + 1}`,
}))
const customTools = JSON.stringify([
	{
		type: "custom",
		name: custom.name,
		description: "Read a report from the owner.",
		input_schema: { type: "object" },
	},
])
const scenarios = {
	batch: { responses: [reads(limit + 1)], requests: 1, exhausted: true },
	exact: { responses: [reads(limit)], requests: 2 },
	approval: { responses: [reads(limit), ask], requests: 2, exhausted: true },
	custom: { responses: [reads(limit), custom], requests: 2, exhausted: true },
	unattended: {
		responses: [reads(limit), [ask, custom]],
		requests: 3,
		unattended,
	},
	unattendedFirst: {
		responses: [refusals, read(1)],
		requests: 3,
		unattended,
		executions: 1,
	},
	pendingApproval: {
		responses: [reads(limit - 1), ask, read(limit + 1)],
		requests: 3,
		exhausted: true,
		pending: {
			tool: ask,
			answer: { type: "confirmation", allow: true, deny_message: "" },
			requests: 2,
			text: "Report written.",
		},
	},
	mixedBatch: {
		responses: [[...reads(limit - 1), ask, read(limit + 1)]],
		requests: 1,
		exhausted: true,
		pending: {
			tool: ask,
			answer: { type: "confirmation", allow: true, deny_message: "" },
			requests: 1,
			text: "Report written.",
		},
	},
	upgrade: {
		responses: [[...reads(limit - 1), custom], read(limit + 1)],
		requests: 2,
		exhausted: true,
		pending: {
			tool: custom,
			answer: { type: "result", text: ownerText, is_error: false },
			requests: 1,
			text: ownerText,
		},
	},
}

const prompt = (id) => `Read the tool limit report for scenario ${id}.`
const makeTurn = (harness, id, scenario) => ({
	...conformanceTurn(harness, 1, prompt(id)),
	builtins: { tools: { write: { policy: "always_ask" } } },
	tools: customTools,
	...(scenario.unattended === undefined ? {} : { unattended: scenario.unattended }),
})

export const makeToolLimitConformance = () => {
	const observed = new Map()
	let nextRequests = 0
	const requestsFor = (harness, id) => observed.get(`${harness}.${id}`) ?? []
	return {
		fetch: (harness, request) =>
			modelResponse(request, (payload) => {
				const prompts = messageText(payload.messages, "user")
				if (prompts.includes(nextPrompt)) {
					nextRequests++
					return report
				}
				const id = Object.keys(scenarios).find((name) => prompts.includes(prompt(name)))
				assert.ok(id, `Unknown tool limit request for ${harness}.`)
				const wire = requestsFor(harness, id)
				const response = scenarios[id].responses[wire.length] ?? report
				wire.push(payload)
				observed.set(`${harness}.${id}`, wire)
				return response
			}),
		verify: async (post, restart) => {
			const run = (harness, id) => {
				const scenario = scenarios[id]
				return {
					harness,
					id,
					scenario,
					path: conformancePath(harness, `limit-${id}`),
					label: `${harness}.${id}`,
					turn: makeTurn(harness, id, scenario),
				}
			}
			const verifyTerminal = async (journey, outcome) => {
				const { harness, id, path, label, scenario } = journey
				const wire = requestsFor(harness, id)
				assert.equal(wire.length, scenario.requests, label)
				assert.equal(await post(`${path}/model-admissions`, {}), scenario.requests, label)
				assert.equal(
					await post(`${path}/workspace-count`, {}),
					scenario.executions ?? (id === "upgrade" ? limit - 1 : limit),
					label,
				)
				if (scenario.exhausted === true) {
					assert.equal(outcome.ok, false, label)
					assert.equal(outcome.error.error_type, "tool_limit", label)
					assert.equal(outcome.error.terminal, false, label)
					const segmentRequests = scenario.requests - (scenario.pending?.requests ?? 0)
					assert.equal(outcome.error.model_usage?.input_tokens ?? 0, 19 * segmentRequests, label)
					assert.equal(outcome.error.model_usage?.output_tokens ?? 0, 7 * segmentRequests, label)
				} else {
					assert.equal(outcome.ok, true, label)
					assert.equal(outcome.reply.text, report, label)
				}
				if (scenario.pending === undefined) {
					const results = outcome.tool_events.filter(({ type }) => type === "tool_result")
					assert.equal(results.length, limit, label)
					const blocked = id === "unattendedFirst" ? limit - 1 : 0
					assert.equal(
						results.filter(({ rejected, is_error }) => is_error && rejected === "blocked").length,
						blocked,
						label,
					)
					assert.equal(
						results.filter(
							({ is_error, content }) =>
								!is_error && content.some(({ text }) => text === "Report read."),
						).length,
						limit - blocked,
						label,
					)
				}
				if (id === "unattended") {
					const { results } = modelHistory(wire[2])
					for (const call of [ask, custom]) {
						const refusal = results.find(({ tool_use_id }) => tool_use_id === call.id)
						assert.equal(refusal?.is_error, true, label)
						assert.match(JSON.stringify(refusal.content), /unattended|automation/iu, label)
					}
				}
				if (id === "unattendedFirst") {
					const { results } = modelHistory(wire[1])
					assert.equal(results.length, limit, label)
					assert.ok(
						results.every(({ is_error }) => is_error === true),
						label,
					)
				}
				if (scenario.pending !== undefined) {
					const { tool, text, answer } = scenario.pending
					if (scenario.requests > scenario.pending.requests) {
						const { results } = modelHistory(wire.at(-1))
						const answered = results.find(({ tool_use_id }) => tool_use_id === tool.id)
						assert.ok(JSON.stringify(answered?.content)?.includes(text), label)
					}
					if (answer.type === "confirmation") {
						const reports = outcome.tool_events.filter(({ type }) => type === "tool_result")
						assert.equal(reports.length, 1, label)
						assert.ok(
							reports[0].content.some(({ text: value }) => value === text),
							label,
						)
					}
				}
			}
			const finished = []
			for (const harness of durableHarnesses) {
				for (const id of [
					"batch",
					"exact",
					"approval",
					"custom",
					"unattended",
					"unattendedFirst",
				]) {
					const journey = run(harness, id)
					const outcome = await post(journey.path, journey.turn)
					await verifyTerminal(journey, outcome)
					finished.push({ journey, outcome, recover: { operationId: journey.turn.operationId } })
				}
			}
			const paused = []
			const preparePause = async (journey) => {
				const { tool, answer, requests } = journey.scenario.pending
				const outcome = await post(journey.path, journey.turn)
				assert.equal(outcome.ok, "paused", journey.label)
				assert.equal(outcome.calls.length, 1, journey.label)
				const [call] = outcome.calls
				assert.equal(call.name, tool.name, journey.label)
				assert.equal(call.awaits, answer.type, journey.label)
				const recover = { operationId: journey.turn.operationId }
				const savedUsage = await post(`${journey.path}/pause`, {
					...recover,
					pause: call.tool_use_id,
					segment: 1,
				})
				assert.equal(savedUsage.input_tokens, 19 * requests, journey.label)
				assert.equal(savedUsage.output_tokens, 7 * requests, journey.label)
				assert.equal(
					outcome.tool_events.filter(({ type }) => type === "tool_result").length,
					limit - 1,
					journey.label,
				)
				assert.equal(await post(`${journey.path}/workspace-count`, {}), limit - 1, journey.label)
				assert.equal(await post(`${journey.path}/model-admissions`, {}), requests, journey.label)
				paused.push({ journey, call, recover, outcome })
			}
			for (const harness of durableHarnesses) {
				await preparePause(run(harness, "pendingApproval"))
				await preparePause(run(harness, "mixedBatch"))
			}
			await restart("previous")
			for (const harness of durableHarnesses) await preparePause(run(harness, "upgrade"))
			await restart()
			for (const { journey, call, recover, outcome } of paused) {
				const {
					path,
					label,
					scenario: { pending },
				} = journey
				const sealed = await post(`${path}/recover`, { ...recover, segment: 1 })
				assert.equal(sealed.ok, "paused", label)
				assert.deepEqual(sealed.calls, [], label)
				assert.equal(sealed.pause_usage.input_tokens, 19 * pending.requests, label)
				assert.equal(sealed.pause_usage.output_tokens, 7 * pending.requests, label)
				const resumed = { ...recover, segment: 2 }
				const restored = await post(`${path}/recover`, resumed)
				assert.equal(restored.ok, "paused", label)
				assert.deepEqual(restored.calls, outcome.calls, label)
				assert.equal(await post(`${path}/model-admissions`, {}), pending.requests, label)
				assert.equal(
					await post(`${path}/answer`, {
						id: call.tool_use_id,
						answer: pending.answer,
					}),
					"delivered",
					label,
				)
				const terminal = await post(`${path}/recover`, resumed)
				await verifyTerminal(journey, terminal)
				finished.push({ journey, outcome: terminal, recover: resumed })
			}
			await restart()
			for (const { journey, outcome, recover } of finished) {
				const { harness, path, label, scenario } = journey
				assert.deepEqual(await post(`${path}/recover`, recover), outcome, label)
				await verifyTerminal(journey, outcome)
				const next = await post(path, conformanceTurn(harness, 2, nextPrompt))
				assert.equal(next.reply?.text, report, label)
				assert.equal(await post(`${path}/model-admissions`, {}), scenario.requests + 1, label)
				process.stdout.write(`Durable tool limit conformance ${label} passed.\n`)
			}
			assert.equal(nextRequests, finished.length)
		},
	}
}
