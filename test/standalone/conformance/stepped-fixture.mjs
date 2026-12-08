import {
	NATIVE_RELAY_ORIGIN,
	antigravityFunctionPrefix,
	antigravityToolAliases,
	managedStepPrompt,
	nativeToolAliases,
} from "@checkfu/harnesses/native-protocol"

/** @param {string} text @returns {Array<Record<string, unknown>>} */
const parseSse = (text) => {
	/** @type {Array<Record<string, unknown>>} */
	const events = []
	for (const line of text.split("\n")) {
		if (!line.startsWith("data: ")) continue
		const raw = line.slice(6).trim()
		if (raw === "" || raw === "[DONE]") continue
		const parsed = JSON.parse(raw)
		if (typeof parsed === "object" && parsed !== null) {
			events.push(/** @type {Record<string, unknown>} */ (parsed))
		}
	}
	return events
}

/**
 * @param {import("@checkfu/harnesses/native-protocol").NativeStepRequest} step
 * @param {(request: Request) => Promise<Response>} relay
 * @param {AbortSignal} signal
 * @returns {Promise<import("@checkfu/harnesses/native-protocol").NativeStepResult>}
 */
const runCodexFixtureStep = async (step, relay, signal) => {
	const catalog = nativeToolAliases(step.tools)
	const nameByAlias = new Map(catalog.map(({ name, alias }) => [alias, name]))
	const aliasByName = new Map(catalog.map(({ name, alias }) => [name, alias]))
	const userContent = [
		{ type: "input_text", text: step.input },
		...(step.images ?? []).map(({ media_type, data }) => ({
			type: "input_image",
			image_url: `data:${media_type};base64,${data}`,
		})),
	]
	const input = [
		...step.history.map(({ role, text }) => ({
			type: "message",
			role,
			content: [{ type: role === "user" ? "input_text" : "output_text", text }],
		})),
		{ type: "message", role: "user", content: userContent },
		...step.results.flatMap(({ id, name, arguments: args, text, isError }) => {
			const alias = aliasByName.get(name) ?? name
			return [
				{ type: "function_call", call_id: id, name: alias, arguments: JSON.stringify(args) },
				{
					type: "function_call_output",
					call_id: id,
					output: isError ? `Tool error: ${text}` : text,
				},
			]
		}),
	]
	const response = await relay(
		new Request(`${NATIVE_RELAY_ORIGIN}/v1/responses`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${step.relayToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: step.model,
				stream: true,
				instructions: step.instructions,
				input,
				tools: catalog.map(({ alias, description, parameters }) => ({
					type: "function",
					name: alias,
					description,
					parameters,
				})),
			}),
			signal,
		}),
	)
	if (!response.ok) throw new Error(`Codex fixture relay failed with ${response.status}.`)
	const events = parseSse(await response.text())
	const completed = events.find((event) => event["type"] === "response.completed")
	const responseObj = completed?.["response"]
	const output =
		typeof responseObj === "object" &&
		responseObj !== null &&
		Array.isArray(/** @type {Record<string, unknown>} */ (responseObj)["output"])
			? /** @type {Array<Record<string, unknown>>} */ (
					/** @type {Record<string, unknown>} */ (responseObj)["output"]
				)
			: []
	const call = output.find((item) => item["type"] === "function_call")
	if (
		call !== undefined &&
		typeof call["call_id"] === "string" &&
		typeof call["name"] === "string" &&
		typeof call["arguments"] === "string"
	) {
		const name = nameByAlias.get(call["name"])
		if (name === undefined) throw new Error(`Unknown Codex alias ${call["name"]}.`)
		return {
			type: "tool_call",
			id: call["call_id"],
			name,
			arguments: /** @type {Record<string, import("effect/Schema").Json>} */ (
				JSON.parse(call["arguments"])
			),
		}
	}
	const message = output.find((item) => item["type"] === "message")
	const content = Array.isArray(message?.["content"])
		? /** @type {Array<Record<string, unknown>>} */ (message["content"])
		: []
	const text = content
		.flatMap((part) =>
			part["type"] === "output_text" && typeof part["text"] === "string" ? [part["text"]] : [],
		)
		.join("")
	return { type: "reply", text }
}

/**
 * @param {import("@checkfu/harnesses/native-protocol").NativeStepRequest} step
 * @param {(request: Request) => Promise<Response>} relay
 * @param {AbortSignal} signal
 * @returns {Promise<import("@checkfu/harnesses/native-protocol").NativeStepResult>}
 */
const runClaudeFixtureStep = async (step, relay, signal) => {
	const catalog = nativeToolAliases(step.tools)
	const nameByAlias = new Map(catalog.map(({ name, alias }) => [`mcp__checkfu__${alias}`, name]))
	const aliasByName = new Map(catalog.map(({ name, alias }) => [name, `mcp__checkfu__${alias}`]))
	const headers = {
		authorization: `Bearer ${step.relayToken}`,
		"content-type": "application/json",
	}
	const sessionId = "nativeSession" in step ? step.nativeSession : undefined
	/** @type {Array<Record<string, unknown>>} */
	let saved = []
	if (sessionId !== undefined) {
		const loaded = await relay(
			new Request(`${NATIVE_RELAY_ORIGIN}/transcript/load`, {
				method: "POST",
				headers,
				body: JSON.stringify({ projectKey: "conformance", sessionId }),
				signal,
			}),
		)
		if (!loaded.ok) throw new Error(`Claude fixture transcript load failed (${loaded.status}).`)
		const parsed = await loaded.json()
		if (Array.isArray(parsed)) saved = /** @type {Array<Record<string, unknown>>} */ (parsed)
	}
	/** @type {Array<Record<string, unknown>>} */
	let messages
	if (saved.length === 0) {
		const userContent = [
			...(step.input.length === 0 ? [] : [{ type: "text", text: step.input }]),
			...(step.images ?? []).map(({ media_type, data }) => ({
				type: "image",
				source: { type: "base64", media_type, data },
			})),
		]
		messages = [{ role: "user", content: userContent }]
		if (sessionId !== undefined) {
			const appended = await relay(
				new Request(`${NATIVE_RELAY_ORIGIN}/transcript/append`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						key: { projectKey: "conformance", sessionId },
						entries: [{ uuid: "user-0", message: messages[0] }],
					}),
					signal,
				}),
			)
			if (!appended.ok)
				throw new Error(`Claude fixture transcript append failed (${appended.status}).`)
		}
	} else {
		const first = saved[0]?.["message"]
		messages = [
			...(typeof first === "object" && first !== null
				? [/** @type {Record<string, unknown>} */ (first)]
				: []),
			...step.results.flatMap(({ id, name, arguments: args, text, isError }) => [
				{
					role: "assistant",
					content: [{ type: "tool_use", id, name: aliasByName.get(name) ?? name, input: args }],
				},
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }],
				},
			]),
		]
	}
	const response = await relay(
		new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: step.model,
				stream: true,
				max_tokens: 1024,
				system: step.instructions,
				messages,
				tools: catalog.map(({ alias, description, parameters }) => ({
					name: `mcp__checkfu__${alias}`,
					description,
					input_schema: parameters,
				})),
			}),
			signal,
		}),
	)
	if (!response.ok) throw new Error(`Claude fixture relay failed with ${response.status}.`)
	const events = parseSse(await response.text())
	/** @type {string | undefined} */
	let callId
	/** @type {string | undefined} */
	let callName
	let callJson = ""
	let text = ""
	for (const event of events) {
		if (event["type"] === "content_block_start") {
			const block = /** @type {Record<string, unknown> | undefined} */ (event["content_block"])
			if (
				block?.["type"] === "tool_use" &&
				typeof block["id"] === "string" &&
				typeof block["name"] === "string"
			) {
				callId = block["id"]
				callName = block["name"]
				callJson = ""
			}
		} else if (event["type"] === "content_block_delta") {
			const delta = /** @type {Record<string, unknown> | undefined} */ (event["delta"])
			if (delta?.["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
				callJson += delta["partial_json"]
			} else if (delta?.["type"] === "text_delta" && typeof delta["text"] === "string") {
				text += delta["text"]
			}
		}
	}
	if (callId !== undefined && callName !== undefined) {
		const name = nameByAlias.get(callName)
		if (name === undefined) throw new Error(`Unknown Claude alias ${callName}.`)
		return {
			type: "tool_call",
			id: callId,
			name,
			arguments: /** @type {Record<string, import("effect/Schema").Json>} */ (
				JSON.parse(callJson || "{}")
			),
		}
	}
	return { type: "reply", text }
}

/**
 * @param {import("@checkfu/harnesses/native-protocol").NativeStepRequest} step
 * @param {(request: Request) => Promise<Response>} relay
 * @param {AbortSignal} signal
 * @returns {Promise<import("@checkfu/harnesses/native-protocol").NativeStepResult>}
 */
const runChatFixtureStep = async (step, relay, signal) => {
	const isAntigravity = step.harness === "antigravity"
	const agCatalog = isAntigravity ? antigravityToolAliases(step.tools) : []
	const agNameByAlias = new Map(
		agCatalog.map(({ name, alias }) => [`${antigravityFunctionPrefix}${alias}`, name]),
	)
	const tools =
		step.tools.length === 0
			? undefined
			: isAntigravity
				? agCatalog.map(({ alias, description, parameters }) => ({
						type: "function",
						function: {
							name: `${antigravityFunctionPrefix}${alias}`,
							description,
							parameters,
						},
					}))
				: [
						{
							type: "function",
							function: {
								name: "CallMcpTool",
								description: "Call a Checkfu MCP tool.",
								parameters: { type: "object" },
							},
						},
					]
	const prompt = managedStepPrompt(step)
	const userContent =
		step.images === undefined || step.images.length === 0
			? prompt
			: [
					{ type: "text", text: prompt },
					...step.images.map(({ media_type, data }) => ({
						type: "image_url",
						image_url: { url: `data:${media_type};base64,${data}` },
					})),
				]
	const url = isAntigravity
		? `${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`
		: `${NATIVE_RELAY_ORIGIN}/v1/chat/completions`
	const response = await relay(
		new Request(url, {
			method: "POST",
			headers: {
				...(isAntigravity ? {} : { authorization: `Bearer ${step.relayToken}` }),
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: step.model,
				stream: true,
				messages: [
					...(step.instructions === "" ? [] : [{ role: "system", content: step.instructions }]),
					{ role: "user", content: userContent },
				],
				...(tools === undefined ? {} : { tools }),
			}),
			signal,
		}),
	)
	if (!response.ok) throw new Error(`${step.harness} fixture relay failed with ${response.status}.`)
	const events = parseSse(await response.text())
	let toolId = ""
	let toolName = ""
	let toolArgs = ""
	let text = ""
	for (const event of events) {
		const choices = event["choices"]
		if (!Array.isArray(choices)) continue
		const choice = /** @type {Record<string, unknown> | undefined} */ (choices[0])
		const delta = /** @type {Record<string, unknown> | undefined} */ (choice?.["delta"])
		if (delta === undefined) continue
		if (typeof delta["content"] === "string") text += delta["content"]
		const toolCalls = delta["tool_calls"]
		if (Array.isArray(toolCalls) && toolCalls.length > 0) {
			const call = /** @type {Record<string, unknown>} */ (toolCalls[0])
			if (typeof call["id"] === "string") toolId = call["id"]
			const fn = /** @type {Record<string, unknown> | undefined} */ (call["function"])
			if (typeof fn?.["name"] === "string") toolName += fn["name"]
			if (typeof fn?.["arguments"] === "string") toolArgs += fn["arguments"]
		}
	}
	if (toolName !== "") {
		const parsed = /** @type {Record<string, import("effect/Schema").Json>} */ (
			JSON.parse(toolArgs || "{}")
		)
		if (isAntigravity) {
			const name = agNameByAlias.get(toolName)
			if (name === undefined) throw new Error(`Unknown Antigravity alias ${toolName}.`)
			return { type: "tool_call", id: toolId || crypto.randomUUID(), name, arguments: parsed }
		}
		const name = typeof parsed["tool_name"] === "string" ? parsed["tool_name"] : toolName
		const args =
			typeof parsed["arguments"] === "object" &&
			parsed["arguments"] !== null &&
			!Array.isArray(parsed["arguments"])
				? /** @type {Record<string, import("effect/Schema").Json>} */ (parsed["arguments"])
				: {}
		return { type: "tool_call", id: toolId || crypto.randomUUID(), name, arguments: args }
	}
	return { type: "reply", text }
}

/**
 * @param {{ state: DurableObjectState, workspace: () => import("@checkfu/harnesses").PiWorkspace, usage: import("@checkfu/harnesses/usage").ModelUsageRecorder, createMcp: NonNullable<import("@checkfu/harnesses").AlternateSessionOptions["createMcp"]> }} host
 * @param {"custom" | "codex" | "claude-code" | "antigravity" | "grok-build"} harness
 * @param {string} baseUrl
 * @param {(request: Request) => Promise<Response>} relay
 * @returns {import("@checkfu/harnesses").HarnessSessionOptions}
 */
export const conformanceSteppedSessionOptions = (host, harness, baseUrl, relay) => {
	switch (harness) {
		case "custom":
			return {
				...host,
				harness: "custom",
				providerConfig: { env: {} },
				custom: { endpoint: `${baseUrl}/step`, token: "conformance-token", fetch },
			}
		case "codex":
			return {
				...host,
				harness: "codex",
				providerConfig: {
					env: { OPENAI_API_KEY: "fixture-model-key" },
					baseUrlOverrides: { openai: baseUrl },
				},
				nativeStep: (step, signal) => runCodexFixtureStep(step, relay, signal),
			}
		case "claude-code":
			return {
				...host,
				harness: "claude-code",
				providerConfig: {
					env: { ANTHROPIC_API_KEY: "fixture-model-key" },
					baseUrlOverrides: { anthropic: baseUrl },
				},
				nativeStep: (step, signal) => runClaudeFixtureStep(step, relay, signal),
			}
		case "antigravity":
		case "grok-build":
			return {
				...host,
				harness,
				providerConfig: {
					env: { OPENROUTER_API_KEY: "fixture-model-key" },
					baseUrlOverrides: { openrouter: baseUrl },
				},
				nativeStep: (step, signal) => runChatFixtureStep(step, relay, signal),
			}
	}
}
