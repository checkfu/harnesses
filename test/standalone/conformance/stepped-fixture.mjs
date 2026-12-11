import {
	NATIVE_RELAY_ORIGIN,
	antigravityFunctionPrefix,
	antigravityToolAliases,
	managedStepPrompt,
	nativeToolAliases,
} from "@checkfu/harnesses/native-protocol"

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null

/** @param {string} text @returns {Array<Record<string, unknown>>} */
const parseSse = (text) => {
	/** @type {Array<Record<string, unknown>>} */
	const events = []
	for (const line of text.split("\n")) {
		if (!line.startsWith("data: ")) {
			continue
		}
		const raw = line.slice(6).trim()
		if (raw === "" || raw === "[DONE]") {
			continue
		}
		const parsed = JSON.parse(raw)
		if (typeof parsed === "object" && parsed !== null) {
			events.push(/** @type {Record<string, unknown>} */ (parsed))
		}
	}
	return events
}

/**
 * Calls the host relay's live inline Checkfu tool endpoint.
 * @param {(request: Request) => Promise<Response>} relay
 * @param {string} relayToken
 * @param {{ readonly id: string; readonly name: string; readonly arguments: Record<string, import("effect/Schema").Json> }} call
 * @param {AbortSignal} signal
 * @returns {Promise<{ readonly kind: "result"; readonly text: string; readonly isError: boolean } | { readonly kind: "paused" | "tool_limit" }>}
 */
const executeInline = async (relay, relayToken, call, signal) => {
	const response = await relay(
		new Request(`${NATIVE_RELAY_ORIGIN}/checkfu-tool`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${relayToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(call),
			signal,
		}),
	)
	if (response.status === 404) {
		return { kind: "paused" }
	}
	if (!response.ok) {
		throw new Error(`Inline tool call failed (${response.status}).`)
	}
	return /** @type {{ readonly kind: "result"; readonly text: string; readonly isError: boolean } | { readonly kind: "paused" | "tool_limit" }} */ (
		await response.json()
	)
}

/**
 * @param {DurableObjectStorage} storage
 * @param {string} key
 * @returns {Array<Record<string, unknown>>}
 */
const loadStoredHistory = (storage, key) =>
	/** @type {Array<Record<string, unknown>>} */ (storage.kv.get(key) ?? [])

/**
 * @param {DurableObjectStorage} storage
 * @param {string} key
 * @param {Array<Record<string, unknown>>} items
 */
const saveStoredHistory = (storage, key, items) => {
	storage.kv.put(key, items)
}

/**
 * @param {import("@checkfu/harnesses/native-protocol").NativeStepRequest} step
 * @param {(request: Request) => Promise<Response>} relay
 * @param {DurableObjectStorage} storage
 * @param {AbortSignal} signal
 * @returns {Promise<import("@checkfu/harnesses/native-protocol").NativeStepResult>}
 */
const runCodexFixtureStep = async (step, relay, storage, signal) => {
	const catalog = nativeToolAliases(step.tools)
	const nameByAlias = new Map(catalog.map(({ name, alias }) => [alias, name]))
	const aliasByName = new Map(catalog.map(({ name, alias }) => [name, alias]))
	const threadId =
		step.harness === "codex" && step.codexThreadId !== undefined
			? step.codexThreadId
			: "codex-conformance-thread"
	const storageKey = `fixture:codex:${threadId}`
	const persisted = loadStoredHistory(storage, storageKey)
	const userContent = [
		{ type: "input_text", text: step.input },
		...(step.images ?? []).map(({ media_type, data }) => ({
			type: "input_image",
			image_url: `data:${media_type};base64,${data}`,
		})),
	]
	/** @type {Array<Record<string, unknown>>} */
	const input =
		persisted.length > 0 && step.results.length === 0
			? [...persisted, { type: "message", role: "user", content: userContent }]
			: [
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
	for (;;) {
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
		if (!response.ok) {
			throw new Error(`Codex fixture relay failed with ${response.status}.`)
		}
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
		const calls = output.flatMap((item) => {
			if (
				item["type"] !== "function_call" ||
				typeof item["call_id"] !== "string" ||
				typeof item["name"] !== "string" ||
				typeof item["arguments"] !== "string"
			) {
				return []
			}
			const name = nameByAlias.get(item["name"])
			if (name === undefined) {
				throw new Error(`Unknown Codex alias ${item["name"]}.`)
			}
			const args = /** @type {Record<string, import("effect/Schema").Json>} */ (
				JSON.parse(item["arguments"])
			)
			return [{ id: item["call_id"], alias: item["name"], rawArgs: item["arguments"], name, args }]
		})
		if (calls.length > 0) {
			const settled = await Promise.all(
				calls.map(async (call) => ({
					call,
					inline: await executeInline(
						relay,
						step.relayToken,
						{ id: call.id, name: call.name, arguments: call.args },
						signal,
					),
				})),
			)
			/** @type {Array<{ readonly id: string; readonly name: string; readonly arguments: Record<string, import("effect/Schema").Json> }>} */
			const paused = []
			for (const { call, inline } of settled) {
				if (inline.kind === "result") {
					input.push(
						{
							type: "function_call",
							call_id: call.id,
							name: call.alias,
							arguments: call.rawArgs,
						},
						{
							type: "function_call_output",
							call_id: call.id,
							output: inline.isError ? `Tool error: ${inline.text}` : inline.text,
						},
					)
				} else {
					paused.push({ id: call.id, name: call.name, arguments: call.args })
				}
			}
			if (paused.length === 0) {
				continue
			}
			const [only] = paused
			if (paused.length === 1 && only !== undefined) {
				return {
					type: "tool_call",
					id: only.id,
					name: only.name,
					arguments: only.arguments,
					codexThreadId: threadId,
				}
			}
			return {
				type: "tool_calls",
				calls: paused,
				codexThreadId: threadId,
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
		saveStoredHistory(storage, storageKey, [
			...input,
			{ type: "message", role: "assistant", content: [{ type: "output_text", text }] },
		])
		return { type: "reply", text, codexThreadId: threadId }
	}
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
		if (!loaded.ok) {
			throw new Error(`Claude fixture transcript load failed (${loaded.status}).`)
		}
		const parsed = await loaded.json()
		if (Array.isArray(parsed)) {
			saved = /** @type {Array<Record<string, unknown>>} */ (parsed)
		}
	}
	const appendEntries = async (/** @type {Array<Record<string, unknown>>} */ entries) => {
		if (sessionId === undefined || entries.length === 0) {
			return
		}
		const appended = await relay(
			new Request(`${NATIVE_RELAY_ORIGIN}/transcript/append`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					key: { projectKey: "conformance", sessionId },
					entries,
				}),
				signal,
			}),
		)
		if (!appended.ok) {
			throw new Error(`Claude fixture transcript append failed (${appended.status}).`)
		}
	}
	/** @type {Array<Record<string, unknown>>} */
	const messages = saved.flatMap((entry) => {
		const msg = entry["message"]
		return isRecord(msg) ? [msg] : []
	})
	if (step.results.length === 0) {
		const userContent = [
			...(step.input.length === 0 ? [] : [{ type: "text", text: step.input }]),
			...(step.images ?? []).map(({ media_type, data }) => ({
				type: "image",
				source: { type: "base64", media_type, data },
			})),
		]
		const userMsg = { role: "user", content: userContent }
		messages.push(userMsg)
		await appendEntries([{ uuid: `user-${saved.length}`, message: userMsg }])
	} else {
		for (const result of step.results) {
			const assistantMsg = {
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: result.id,
						name: aliasByName.get(result.name) ?? result.name,
						input: result.arguments,
					},
				],
			}
			const resultMsg = {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: result.id,
						content: result.text,
						is_error: result.isError,
					},
				],
			}
			messages.push(assistantMsg, resultMsg)
		}
	}
	let entrySeq = saved.length + 1
	for (;;) {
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
		if (!response.ok) {
			throw new Error(`Claude fixture relay failed with ${response.status}.`)
		}
		const events = parseSse(await response.text())
		/** @type {Map<number, { id: string; alias: string; json: string }>} */
		const blocksByIndex = new Map()
		let text = ""
		for (const event of events) {
			if (event["type"] === "content_block_start") {
				const index = typeof event["index"] === "number" ? event["index"] : 0
				const block = /** @type {Record<string, unknown> | undefined} */ (event["content_block"])
				if (
					block?.["type"] === "tool_use" &&
					typeof block["id"] === "string" &&
					typeof block["name"] === "string"
				) {
					blocksByIndex.set(index, { id: block["id"], alias: block["name"], json: "" })
				}
			} else if (event["type"] === "content_block_delta") {
				const index = typeof event["index"] === "number" ? event["index"] : 0
				const delta = /** @type {Record<string, unknown> | undefined} */ (event["delta"])
				if (delta?.["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
					const entry = blocksByIndex.get(index)
					if (entry !== undefined) {
						entry.json += delta["partial_json"]
					}
				} else if (delta?.["type"] === "text_delta" && typeof delta["text"] === "string") {
					text += delta["text"]
				}
			}
		}
		const calls = [...blocksByIndex.entries()]
			.sort(([a], [b]) => a - b)
			.map(([, entry]) => {
				const name = nameByAlias.get(entry.alias)
				if (name === undefined) {
					throw new Error(`Unknown Claude alias ${entry.alias}.`)
				}
				const args = /** @type {Record<string, import("effect/Schema").Json>} */ (
					JSON.parse(entry.json || "{}")
				)
				return { id: entry.id, alias: entry.alias, name, args }
			})
		if (calls.length > 0) {
			const readOnlySet = new Set(
				catalog.filter((tool) => tool.readOnlyHint === true).map(({ name }) => name),
			)
			const runCall = async (/** @type {(typeof calls)[number]} */ call) => ({
				call,
				inline: await executeInline(
					relay,
					step.relayToken,
					{ id: call.id, name: call.name, arguments: call.args },
					signal,
				),
			})
			const settled = calls.every((call) => readOnlySet.has(call.name))
				? await Promise.all(calls.map(runCall))
				: await (async () => {
						/** @type {Array<Awaited<ReturnType<typeof runCall>>>} */
						const out = []
						for (const call of calls) {
							out.push(await runCall(call))
						}
						return out
					})()
			const inlineSettled = settled.filter((entry) => entry.inline.kind === "result")
			const paused = settled
				.filter((entry) => entry.inline.kind !== "result")
				.map(({ call }) => ({ id: call.id, name: call.name, arguments: call.args }))
			if (inlineSettled.length > 0) {
				const assistantMsg = {
					role: "assistant",
					content: inlineSettled.map(({ call }) => ({
						type: "tool_use",
						id: call.id,
						name: call.alias,
						input: call.args,
					})),
				}
				const resultMsg = {
					role: "user",
					content: inlineSettled.map(({ call, inline }) => ({
						type: "tool_result",
						tool_use_id: call.id,
						content: inline.kind === "result" ? inline.text : "",
						is_error: inline.kind === "result" ? inline.isError : true,
					})),
				}
				messages.push(assistantMsg, resultMsg)
				await appendEntries([
					{ uuid: `inline-use-${entrySeq++}`, message: assistantMsg },
					{ uuid: `inline-res-${entrySeq++}`, message: resultMsg },
				])
			}
			if (paused.length === 0) {
				continue
			}
			const [only] = paused
			if (paused.length === 1 && only !== undefined) {
				return {
					type: "tool_call",
					id: only.id,
					name: only.name,
					arguments: only.arguments,
				}
			}
			return {
				type: "tool_calls",
				calls: paused,
			}
		}
		const assistantReply = { role: "assistant", content: [{ type: "text", text }] }
		await appendEntries([{ uuid: `reply-${entrySeq}`, message: assistantReply }])
		return { type: "reply", text }
	}
}

/**
 * @param {import("@checkfu/harnesses/native-protocol").NativeStepRequest} step
 * @param {(request: Request) => Promise<Response>} relay
 * @param {DurableObjectStorage} storage
 * @param {AbortSignal} signal
 * @returns {Promise<import("@checkfu/harnesses/native-protocol").NativeStepResult>}
 */
const runChatFixtureStep = async (step, relay, storage, signal) => {
	const isAntigravity = step.harness === "antigravity"
	const agCatalog = isAntigravity ? antigravityToolAliases(step.tools) : []
	const agNameByAlias = new Map(
		agCatalog.map(({ name, alias }) => [`${antigravityFunctionPrefix}${alias}`, name]),
	)
	const sessionKey = isAntigravity
		? `fixture:ag:${step.harness === "antigravity" && step.antigravityConversationId ? step.antigravityConversationId : "ag-conformance-session"}`
		: `fixture:grok:${step.harness === "grok-build" && step.grokSessionId ? step.grokSessionId : "grok-conformance-session"}`
	const sessionId = isAntigravity ? "ag-conformance-session" : "grok-conformance-session"
	const persisted = loadStoredHistory(storage, sessionKey)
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
	const prompt =
		step.results.length === 0 && (persisted.length > 0 || step.history.length === 0)
			? step.input
			: managedStepPrompt(step)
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
	/** @type {Array<Record<string, unknown>>} */
	const messages = [
		...(step.instructions === "" ? [] : [{ role: "system", content: step.instructions }]),
		...(step.results.length === 0 ? persisted : []),
		{ role: "user", content: userContent },
	]
	const url = isAntigravity
		? `${NATIVE_RELAY_ORIGIN}/model/${step.relayToken}/v1/chat/completions`
		: `${NATIVE_RELAY_ORIGIN}/v1/chat/completions`
	for (;;) {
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
					messages,
					...(tools === undefined ? {} : { tools }),
				}),
				signal,
			}),
		)
		if (!response.ok) {
			throw new Error(`${step.harness} fixture relay failed with ${response.status}.`)
		}
		const events = parseSse(await response.text())
		let toolId = ""
		let toolName = ""
		let toolArgs = ""
		let text = ""
		for (const event of events) {
			const choices = event["choices"]
			if (!Array.isArray(choices)) {
				continue
			}
			const choice = /** @type {Record<string, unknown> | undefined} */ (choices[0])
			const delta = /** @type {Record<string, unknown> | undefined} */ (choice?.["delta"])
			if (delta === undefined) {
				continue
			}
			if (typeof delta["content"] === "string") {
				text += delta["content"]
			}
			const toolCalls = delta["tool_calls"]
			if (Array.isArray(toolCalls) && toolCalls.length > 0) {
				const call = /** @type {Record<string, unknown>} */ (toolCalls[0])
				if (typeof call["id"] === "string") {
					toolId = call["id"]
				}
				const fn = /** @type {Record<string, unknown> | undefined} */ (call["function"])
				if (typeof fn?.["name"] === "string") {
					toolName += fn["name"]
				}
				if (typeof fn?.["arguments"] === "string") {
					toolArgs += fn["arguments"]
				}
			}
		}
		if (toolName !== "") {
			const parsed = /** @type {Record<string, import("effect/Schema").Json>} */ (
				JSON.parse(toolArgs || "{}")
			)
			const callId = toolId || crypto.randomUUID()
			let logicalName
			/** @type {Record<string, import("effect/Schema").Json>} */
			let logicalArgs
			if (isAntigravity) {
				logicalName = agNameByAlias.get(toolName)
				if (logicalName === undefined) {
					throw new Error(`Unknown Antigravity alias ${toolName}.`)
				}
				logicalArgs = parsed
			} else {
				logicalName = typeof parsed["tool_name"] === "string" ? parsed["tool_name"] : toolName
				logicalArgs =
					typeof parsed["arguments"] === "object" &&
					parsed["arguments"] !== null &&
					!Array.isArray(parsed["arguments"])
						? /** @type {Record<string, import("effect/Schema").Json>} */ (parsed["arguments"])
						: {}
			}
			const inline = await executeInline(
				relay,
				step.relayToken,
				{ id: callId, name: logicalName, arguments: logicalArgs },
				signal,
			)
			if (inline.kind === "result") {
				messages.push(
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: callId,
								type: "function",
								function: { name: toolName, arguments: toolArgs },
							},
						],
					},
					{ role: "tool", tool_call_id: callId, content: inline.text },
				)
				continue
			}
			return {
				type: "tool_call",
				id: callId,
				name: logicalName,
				arguments: logicalArgs,
				...(isAntigravity
					? { antigravityConversationId: sessionId }
					: { grokSessionId: sessionId }),
			}
		}
		const savedWithoutSystem = [
			...messages.filter((msg) => msg["role"] !== "system"),
			{ role: "assistant", content: text },
		]
		saveStoredHistory(storage, sessionKey, savedWithoutSystem)
		return {
			type: "reply",
			text,
			...(isAntigravity ? { antigravityConversationId: sessionId } : { grokSessionId: sessionId }),
		}
	}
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
				nativeWorkspaceDir: "/workspace",
				nativeStep: (step, signal) => runCodexFixtureStep(step, relay, host.state.storage, signal),
			}
		case "claude-code":
			return {
				...host,
				harness: "claude-code",
				providerConfig: {
					env: { ANTHROPIC_API_KEY: "fixture-model-key" },
					baseUrlOverrides: { anthropic: baseUrl },
				},
				nativeWorkspaceDir: "/workspace",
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
				nativeWorkspaceDir: "/workspace",
				nativeStep: (step, signal) => runChatFixtureStep(step, relay, host.state.storage, signal),
			}
	}
}
