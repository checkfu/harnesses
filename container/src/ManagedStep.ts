import { randomUUID } from "node:crypto"
import { once } from "node:events"
import type {
	NativeInlineToolRequest,
	NativeInlineToolResponse,
	NativeStepResult,
	NativeToolCallItem,
	VendorStepRequest,
	nativeToolAliases,
} from "../../src/Protocol/Native.ts"
import { managedStepPrompt } from "../../src/Protocol/Native.ts"
import { openStepMcp } from "./StepMcp.ts"
import { toolArgumentRefusal } from "./ToolArguments.ts"

const PAUSE_BATCH_QUIESCE_MS = 50
const validToolIdentifier = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value)

type Step = Pick<
	VendorStepRequest,
	"instructions" | "input" | "history" | "toolHistory" | "tools" | "results" | "images"
>

// Older relays bind attached images to the wrapped managed prompt.
export const directManagedPrompt = (step: Step, hasNativeSession: boolean): string | undefined =>
	!step.images?.length &&
	step.results.length === 0 &&
	(hasNativeSession || (step.history.length === 0 && (step.toolHistory?.length ?? 0) === 0))
		? step.input
		: undefined

interface EngineInput {
	readonly instructions: string
	readonly prompt: string
	readonly mcp: { readonly url: string; readonly token: string }
	readonly toolNames: ReadonlySet<string>
	readonly signal: AbortSignal
}

export const runManagedStep = async (
	step: Step,
	signal: AbortSignal,
	run: (input: EngineInput) => Promise<string>,
	registeredTools: ReturnType<typeof nativeToolAliases> = step.tools.map((tool) => ({
		...tool,
		alias: tool.name,
	})),
	exposeToolSchemas = false,
	inline?: {
		readonly execute?: (
			call: NativeInlineToolRequest,
			signal: AbortSignal,
		) => Promise<NativeInlineToolResponse>
		readonly prompt?: string
	},
): Promise<NativeStepResult> => {
	signal.throwIfAborted()
	const engine = new AbortController()
	const parked = new AbortController()
	const active = AbortSignal.any([engine.signal, signal])
	const token = randomUUID()
	const names = new Map(registeredTools.map(({ alias, name }) => [alias, name]))
	const observed = Promise.withResolvers<NativeStepResult>()
	const pausedCalls: Array<NativeToolCallItem> = []
	let inFlight = 0
	let quiesceTimer: ReturnType<typeof setTimeout> | undefined
	const clearQuiesce = () => {
		if (quiesceTimer !== undefined) {
			clearTimeout(quiesceTimer)
			quiesceTimer = undefined
		}
	}
	const schedulePauseFlush = () => {
		clearQuiesce()
		if (inFlight > 0 || pausedCalls.length === 0) {
			return
		}
		quiesceTimer = setTimeout(() => {
			quiesceTimer = undefined
			if (inFlight > 0 || pausedCalls.length === 0) {
				return
			}
			const [only] = pausedCalls
			if (pausedCalls.length === 1 && only !== undefined) {
				observed.resolve({
					type: "tool_call",
					id: only.id,
					name: only.name,
					arguments: only.arguments,
				})
				return
			}
			observed.resolve({
				type: "tool_calls",
				calls: [...pausedCalls],
			})
		}, PAUSE_BATCH_QUIESCE_MS)
	}
	const mcp = await openStepMcp({
		token,
		exposeToolSchemas,
		tools: registeredTools.map(({ alias, name, description, parameters, readOnlyHint }) => ({
			name: alias,
			description: alias === name ? description : `Checkfu tool ${name}. ${description}`,
			parameters,
			...(readOnlyHint === true ? { readOnlyHint: true } : {}),
		})),
		call: async (alias, arguments_, requested, meta) => {
			active.throwIfAborted()
			const name = names.get(alias)
			if (name === undefined) {
				throw new Error("The engine called an unavailable Checkfu tool.")
			}
			const refusal = toolArgumentRefusal(name, arguments_)
			if (refusal !== undefined) {
				return { text: refusal, isError: true }
			}
			const id = validToolIdentifier(meta?.["callId"]) ? meta["callId"] : randomUUID()
			clearQuiesce()
			inFlight += 1
			let settledInline = false
			try {
				if (inline?.execute !== undefined) {
					const outcome = await inline.execute(
						{ id, name, arguments: arguments_ },
						AbortSignal.any([active, requested]),
					)
					if (outcome.kind === "result") {
						settledInline = true
						return {
							text: outcome.text,
							isError: outcome.isError,
							...(outcome.content === undefined ? {} : { content: outcome.content }),
						}
					}
				}
				if (!pausedCalls.some((entry) => entry.id === id)) {
					pausedCalls.push({ id, name, arguments: arguments_ })
				}
			} finally {
				inFlight -= 1
				if (inFlight === 0 && pausedCalls.length > 0) {
					schedulePauseFlush()
				}
			}
			if (settledInline) {
				throw new Error("Unreachable inline settlement.")
			}
			// An error response during shutdown lets the runner continue the model turn
			// while the host is still collecting the tool call for approval.
			const waiting = AbortSignal.any([parked.signal, requested])
			waiting.throwIfAborted()
			await once(waiting, "abort")
			throw new Error("The Checkfu tool was not settled.")
		},
	})
	const task = Promise.resolve().then(() =>
		run({
			instructions: step.instructions,
			prompt: inline?.prompt ?? managedStepPrompt(step),
			mcp: { url: mcp.url, token },
			toolNames: new Set(names.keys()),
			signal: active,
		}),
	)
	try {
		const result = await Promise.race([
			observed.promise,
			task.then((text): NativeStepResult => ({ type: "reply", text })),
		])
		signal.throwIfAborted()
		return result
	} finally {
		clearQuiesce()
		engine.abort()
		await task.catch(() => undefined)
		parked.abort()
		await mcp.close()
	}
}
