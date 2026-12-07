import assert from "node:assert/strict"
import { harnessCapabilities, turnOperationId } from "@checkfu/harnesses/session-protocol"
import { modelResponse } from "../messages.mjs"
import { conformancePath, durableHarnesses } from "./fixture.mjs"
import knownGaps from "./known-gaps.json" with { type: "json" }

const notes = ["Vancouver", "Toronto"]
const calls = notes.map((note) => ({
	id: `toolu_conformance_${note.toLowerCase()}`,
	name: "read_host_note",
	input: { note },
}))
const completed = "Both host notes were read."
const followUp = "Continued with the same host notes."
const initialPrompt = "Read the Vancouver and Toronto host notes."
const followUpPrompt = "Continue using those host notes."

const blocks = (messages, role, type) =>
	messages.flatMap(({ role: messageRole, content }) =>
		messageRole === role && Array.isArray(content)
			? content.filter((block) => block.type === type)
			: [],
	)

const messageText = (messages, role) =>
	messages.filter((message) => message.role === role).flatMap(({ content }) =>
		typeof content === "string"
			? [content]
			: content.filter(({ type }) => type === "text").map(({ text }) => text),
	)

const modelHistory = ({ messages }) => ({
	uses: blocks(messages, "assistant", "tool_use"),
	results: blocks(messages, "user", "tool_result"),
})

const checkToolExchange = ({ uses, results }, reason) => {
	assert.deepEqual(
		uses.map(({ id, name, input }) => ({ id, name, input })).sort((a, b) => a.id.localeCompare(b.id)),
		[...calls].sort((a, b) => a.id.localeCompare(b.id)),
		reason,
	)
	assert.equal(results.length, 2, reason)
	for (const { id, input: { note } } of calls) {
		const result = results.find(({ tool_use_id }) => tool_use_id === id)
		assert.ok(result, reason)
		assert.notEqual(result.is_error, true, reason)
		assert.match(JSON.stringify(result.content), new RegExp(`Host note ${note} read\\.`, "u"), reason)
	}
}

const checkPublishedToolExchange = (events, harness) => {
	const uses = events.filter(({ type }) => type === "tool_use")
	const results = events.filter(({ type }) => type === "tool_result")
	assert.equal(uses.length, 2, harness)
	assert.equal(results.length, 2, harness)
	assert.notEqual(uses[0].tool_use_id, uses[1].tool_use_id, harness)
	for (const { name, input: { note } } of calls) {
		const use = uses.find((event) => event.name === name && event.input.note === note)
		assert.ok(use, harness)
		const result = results.find(({ tool_use_id }) => tool_use_id === use.tool_use_id)
		assert.ok(result, harness)
		assert.equal(result.is_error, false, harness)
		assert.deepEqual(result.content, [{ type: "text", text: `Host note ${note} read.` }], harness)
	}
}

const turn = (harness, number, text) => ({
	harness,
	operationId: turnOperationId(number),
	turn: number,
	provider: harness === "deepseek" ? "deepseek" : "anthropic",
	modelId: harness === "deepseek" ? "deepseek-v4.1-flash" : "claude-sonnet-4-6",
	system: null,
	text,
	unpublishedOperationIds: [],
})

export const makeDurableConformance = () => {
	const requests = new Map(durableHarnesses.map((harness) => [harness, []]))
	return {
		fetch: (harness, request) => {
			const seen = requests.get(harness)
			assert.ok(seen, "Unexpected conformance provider request.")
			return modelResponse(request, (payload) => {
				seen.push(payload)
				switch (seen.length) {
					case 1:
						return calls
					case 2:
						return completed
					case 3:
						return followUp
					default:
						throw new Error(`Unexpected model request for ${harness}.`)
				}
			})
		},
		verify: async (post, restart) => {
			const actual = new Map()
			const gaps = []
			for (const harness of durableHarnesses) {
				const path = conformancePath(harness)
				const reply = await post(path, turn(harness, 1, initialPrompt))
				assert.equal(reply.reply?.text, completed, `${harness}: ${JSON.stringify(reply)}`)
				assert.equal(reply.ok, true, harness)
				const [firstRequest, completionRequest] = requests.get(harness)
				assert.equal(requests.get(harness).length, 2, harness)
				assert.ok(firstRequest.tools.some(({ name }) => name === calls[0].name), harness)
				assert.ok(messageText(firstRequest.messages, "user").includes(initialPrompt), harness)
				checkToolExchange(modelHistory(completionRequest), harness)
				checkPublishedToolExchange(reply.tool_events, harness)
				const events = await post(`${path}/conformance-tool-events`, {})
				assert.equal(events.length, 4, harness)
				for (const phase of ["started", "finished"]) {
					assert.deepEqual(
						events.filter((event) => event.phase === phase).map(({ note }) => note).sort(),
						[...notes].sort(),
						harness,
					)
				}
				actual.set(harness, events)
			}
			await restart()
			for (const harness of durableHarnesses) {
				const path = conformancePath(harness)
				const reply = await post(path, turn(harness, 2, followUpPrompt))
				assert.equal(reply.reply?.text, followUp, `${harness}: ${JSON.stringify(reply)}`)
				assert.equal(requests.get(harness).length, 3, harness)
				const { messages } = requests.get(harness)[2]
				const userMessages = messageText(messages, "user")
				assert.ok(userMessages.includes(initialPrompt), harness)
				assert.equal(userMessages.at(-1), followUpPrompt, harness)
				assert.ok(messageText(messages, "assistant").includes(completed), harness)
				const earlier = modelHistory({ messages })
				const crossTurnToolHistory = earlier.uses.length > 0 || earlier.results.length > 0
				if (crossTurnToolHistory) checkToolExchange(earlier, harness)
				const events = actual.get(harness)
				assert.deepEqual(await post(`${path}/conformance-tool-events`, {}), events, harness)
				const capabilities = { crossTurnToolHistory, parallelTools: events[1].phase === "started" }
				for (const [capability, supported] of Object.entries(capabilities)) {
					const key = `${harness}.${capability}`
					assert.equal(supported, harnessCapabilities[harness][capability], key)
					if (!supported) gaps.push(key)
				}
				process.stdout.write(`Durable conformance ${harness}: ${JSON.stringify(capabilities)}\n`)
			}

			assert.deepEqual(
				gaps.sort(),
				knownGaps.map(({ harness, capability }) => `${harness}.${capability}`).sort(),
				"The executed conformance gaps changed.",
			)
		},
	}
}
