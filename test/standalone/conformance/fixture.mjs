const sessionPrefix = "conformance-"

// Miniflare intercepts these fixture endpoints through its outbound service.
const durableEndpoints = {
	pi: {
		tools: "http://127.0.0.1:38001",
		approvals: "http://127.0.0.1:38004",
		limits: "http://127.0.0.1:38007",
	},
	deepseek: {
		tools: "http://127.0.0.1:38002",
		approvals: "http://127.0.0.1:38005",
		limits: "http://127.0.0.1:38008",
	},
	opencode: {
		tools: "http://127.0.0.1:38003",
		approvals: "http://127.0.0.1:38006",
		limits: "http://127.0.0.1:38009",
	},
}

const steppedEndpoints = {
	custom: {
		tools: "http://127.0.0.1:38010",
		approvals: "http://127.0.0.1:38015",
		limits: "http://127.0.0.1:38020",
	},
	codex: {
		tools: "http://127.0.0.1:38011",
		approvals: "http://127.0.0.1:38016",
		limits: "http://127.0.0.1:38021",
	},
	"claude-code": {
		tools: "http://127.0.0.1:38012",
		approvals: "http://127.0.0.1:38017",
		limits: "http://127.0.0.1:38022",
	},
	antigravity: {
		tools: "http://127.0.0.1:38013",
		approvals: "http://127.0.0.1:38018",
		limits: "http://127.0.0.1:38023",
	},
	"grok-build": {
		tools: "http://127.0.0.1:38014",
		approvals: "http://127.0.0.1:38019",
		limits: "http://127.0.0.1:38024",
	},
}

const endpoints = { ...durableEndpoints, ...steppedEndpoints }

export const durableHarnesses = Object.keys(durableEndpoints)
export const steppedHarnesses = Object.keys(steppedEndpoints)
export const allHarnesses = [...durableHarnesses, ...steppedHarnesses]

/** @param {string} name */
export const conformanceSessionOf = (name) => {
	const [harness, scenario] = name.slice(sessionPrefix.length).split(".")
	/** @type {"tools" | "approvals" | "limits"} */
	const suite =
		scenario === undefined ? "tools" : scenario.startsWith("limit-") ? "limits" : "approvals"
	return name.startsWith(sessionPrefix) && harness !== undefined && allHarnesses.includes(harness)
		? { harness: /** @type {keyof typeof endpoints} */ (harness), suite }
		: undefined
}

/** @param {string} harness @param {string} [scenario] */
export const conformancePath = (harness, scenario) =>
	`/${sessionPrefix}${harness}${scenario === undefined ? "" : `.${scenario}`}`

/** @param {NonNullable<ReturnType<typeof conformanceSessionOf>>} session */
export const conformanceModelOrigin = ({ harness, suite }) => endpoints[harness][suite]

/** @param {string} origin */
export const conformanceModelRoute = (origin) => {
	for (const [harness, suites] of Object.entries(endpoints)) {
		if (suites.tools === origin) {
			return { harness, suite: "tools" }
		}
		if (suites.approvals === origin) {
			return { harness, suite: "approvals" }
		}
		if (suites.limits === origin) {
			return { harness, suite: "limits" }
		}
	}
	return undefined
}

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
				const timer = setTimeout(() => bothStarted.resolve(undefined), 1000)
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
