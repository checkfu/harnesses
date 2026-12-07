const sessionPrefix = "conformance-"

// Miniflare intercepts these fixture endpoints through its outbound service.
const conformanceModelOrigins = {
	pi: "http://127.0.0.1:38001",
	deepseek: "http://127.0.0.1:38002",
	opencode: "http://127.0.0.1:38003",
}

export const durableHarnesses = Object.keys(conformanceModelOrigins)

/** @param {string} name */
export const conformanceHarnessOf = (name) => {
	const harness = name.slice(sessionPrefix.length)
	return name.startsWith(sessionPrefix) && durableHarnesses.includes(harness)
		? /** @type {keyof typeof conformanceModelOrigins} */ (harness)
		: undefined
}

/** @param {string} harness */
export const conformancePath = (harness) => `/${sessionPrefix}${harness}`

/** @param {keyof typeof conformanceModelOrigins} harness */
export const conformanceModelOrigin = (harness) => conformanceModelOrigins[harness]

/** @param {string} origin */
export const conformanceModelHarness = (origin) =>
	Object.entries(conformanceModelOrigins).find(([, endpoint]) => endpoint === origin)?.[0]

const toolEventKey = "fixture:conformance-tool-events"

/** @typedef {{ phase: "started" | "finished", note: string }} ToolEvent */

/** @param {DurableObjectStorage} storage */
export const readToolEvents = (storage) =>
	/** @type {ToolEvent[]} */ (storage.kv.get(toolEventKey) ?? [])

/**
 * A concurrent second call releases the first. Otherwise the first can finish
 * and the engine can start its next call.
 * @param {DurableObjectStorage} storage
 * @param {import("@checkfu/harnesses").PiWorkspace} workspace
 * @returns {import("@checkfu/harnesses").PiWorkspace}
 */
export const conformanceWorkspace = (storage, workspace) => {
	/** @type {PromiseWithResolvers<undefined>} */
	const bothStarted = Promise.withResolvers()
	const record = (/** @type {ToolEvent["phase"]} */ phase, /** @type {string} */ note) => {
		const events = readToolEvents(storage)
		storage.kv.put(toolEventKey, [...events, { phase, note }])
		return events.length
	}
	return {
		...workspace,
		call: async (turn, call, taskId, signal) => {
			const args = call.arguments
			if (
				typeof args !== "object" ||
				args === null ||
				!("note" in args) ||
				typeof args.note !== "string"
			) {
				throw new Error("Expected one host note name.")
			}
			const { note } = args
			if (record("started", note) === 0) {
				const timer = setTimeout(() => bothStarted.resolve(undefined), 1_000)
				try {
					await bothStarted.promise
				} finally {
					clearTimeout(timer)
				}
			} else {
				bothStarted.resolve(undefined)
			}
			const result = await workspace.call(turn, call, taskId, signal)
			record("finished", note)
			return result
		},
	}
}
