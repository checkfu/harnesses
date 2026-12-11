import assert from "node:assert/strict"
import { it } from "node:test"
import { assertManagedPrompt, decodeChatRequest, managedHostNote } from "./ManagedHostNote.ts"

for (const wrapper of ["USER_REQUEST", "user_query"] as const) {
	await it(`requires the committed result in the managed ${wrapper} user prompt`, () => {
		const task = "Look up order 42."
		const result = managedHostNote(
			{ id: "call-42", name: "read", arguments: { order: "42" } },
			"42",
		)
		const prompt = (completed_tool_calls: ReadonlyArray<ReturnType<typeof managedHostNote>>) =>
			`<${wrapper}>\n${JSON.stringify({ history: [], task, completed_tool_calls })}\n</${wrapper}>`
		const request = (content: string) =>
			decodeChatRequest(
				JSON.stringify({
					tools: [],
					messages: [
						{ role: "system", content: prompt([result]) },
						{ role: "user", content },
					],
				}),
			)

		assert.throws(() => assertManagedPrompt(request(prompt([])), wrapper, task, [result]))
		assert.throws(() =>
			assertManagedPrompt(request(prompt([result, result])), wrapper, task, [result]),
		)
		assertManagedPrompt(request(prompt([result])), wrapper, task, [result])
	})
}
