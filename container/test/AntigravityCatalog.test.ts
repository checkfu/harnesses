import assert from "node:assert/strict"
import type * as Schema from "effect/Schema"
import { once } from "node:events"
import { createServer } from "node:http"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import { antigravityToolAliases } from "../../src/Protocol/Native.ts"
import { runAntigravityStep } from "../src/Antigravity.ts"
import { toolSchemaUri } from "../src/StepMcp.ts"
import { decodeChatRequest } from "./ManagedHostNote.ts"

const python = process.env["CHECKFU_ANTIGRAVITY_PYTHON"]
if (python !== undefined) {
	await it(
		"reads a late tool schema and calls that admitted tool in a large catalog",
		{ timeout: 90_000 },
		async () => {
			const target = "mcp__catalog__find_the_original_order_reference_in_the_expanded_catalog"
			const parameters = {
				type: "object",
				properties: {
					order: { type: "string", description: "Exact order reference from Checkfu." },
				},
				required: ["order"],
			}
			const args = { order: "fixture-123" }
			const tools = Array.from({ length: 500 }, (_, index) => ({
				name: index === 449 ? target : `catalog_tool_${index}`,
				description: `Read catalog entry ${index}. ${"Inventory detail. ".repeat(18)}`,
				parameters:
					index === 449
						? {
								...parameters,
								properties: {
									...parameters.properties,
									note: {
										type: "string",
										description: "Additional input documentation. ".repeat(4500),
									},
								},
							}
						: parameters,
			}))
			const aliases = antigravityToolAliases(tools).map(({ alias }) => alias)
			const alias = aliases[449]!
			assert.match(alias, /^cf449_/u)
			const failures: Array<unknown> = []
			let requests = 0
			const provider = createServer(
				(request, response) =>
					void (async () => {
						try {
							const body = decodeChatRequest(await text(request))
							assert.equal(request.url, "/v1/chat/completions")
							assert.deepEqual(
								body.tools
									.map(({ function: tool }) => tool?.name ?? "")
									.toSorted((left, right) => left.localeCompare(right)),
								["call_mcp_tool", "list_resources", "read_resource"],
							)
							const round = ++requests
							assert.ok(round <= 5)
							const system = JSON.stringify(body.messages.filter(({ role }) => role === "system"))
							assert.deepEqual(
								aliases.filter((name) => !system.includes(name)),
								[],
							)
							const result = JSON.stringify(
								body.messages.findLast(({ role }) => role === "tool")?.content ?? "",
							)
							if (round === 2) {
								assert.equal(result.includes("Exact order reference from Checkfu"), true)
								assert.equal(result.includes(`${toolSchemaUri}${alias}/4096`), true)
							} else if (round === 3) {
								assert.equal(result.includes("Additional input documentation."), true)
								assert.equal(result.includes(`${toolSchemaUri}${alias}/8192`), true)
							} else if (round > 3) {
								assert.equal(result.includes("Additional input documentation."), false)
							}
							const resource = [alias, `${alias}/4096`, "not_admitted"][round - 1]
							const functionArgs =
								resource === undefined
									? {
											ServerName: "checkfu",
											ToolName: round === 5 ? alias : "not_admitted",
											Arguments: args,
										}
									: { ServerName: "checkfu", Uri: toolSchemaUri + resource }
							const call = {
								index: 0,
								id: `call_${round}`,
								type: "function",
								function: {
									name: resource === undefined ? "call_mcp_tool" : "read_resource",
									arguments: JSON.stringify({
										...functionArgs,
										toolSummary: "Catalog lookup",
										toolAction: "Reading catalog",
									}),
								},
							}
							const chunk = (delta: Schema.JsonObject, finish_reason: string | null = null) =>
								`data: ${JSON.stringify({
									id: "chatcmpl_catalog_fixture",
									object: "chat.completion.chunk",
									model: "fixture",
									created: 1,
									choices: [{ index: 0, delta, finish_reason }],
								})}\n\n`
							response
								.writeHead(200, { "content-type": "text/event-stream" })
								.end(
									chunk({ role: "assistant" }) +
										chunk({ tool_calls: [call] }) +
										chunk({}, "tool_calls") +
										"data: [DONE]\n\n",
								)
						} catch (error) {
							failures.push(error)
							response.writeHead(500).end()
						}
					})(),
			)
			provider.listen(0, "127.0.0.1")
			await once(provider, "listening")
			try {
				const address = provider.address()
				assert.ok(address !== null && typeof address !== "string")
				const call = await runAntigravityStep(
					{
						python,
						model: "fixture",
						modelUrl: new URL(`http://127.0.0.1:${address.port}/v1`),
						lazyTools: true,
						input: "Find the exact order reference.",
						instructions: "",
						history: [],
						tools,
						results: [],
					},
					AbortSignal.timeout(60_000),
				)
				assert.equal(call.type, "tool_call")
				assert.equal(call.name, target)
				assert.deepEqual(call.arguments, args)
				assert.equal(requests, 5)
			} catch (error) {
				if (failures.length === 0) {
					throw error
				}
				throw new AggregateError(failures, "Antigravity did not complete the catalog fixture.", {
					cause: error,
				})
			} finally {
				provider.closeAllConnections()
				await new Promise<void>((resolve, reject) => {
					provider.close((error) => (error ? reject(error) : resolve()))
				})
			}
		},
	)
}
