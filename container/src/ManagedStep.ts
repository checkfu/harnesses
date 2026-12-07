import { randomUUID } from "node:crypto"
import { once } from "node:events"
import type {
	NativeStepResult,
	VendorStepRequest,
	nativeToolAliases,
} from "../../src/Protocol/Native.ts"
import { managedStepPrompt } from "../../src/Protocol/Native.ts"
import { MAX_TOOL_INPUT_JSON_LENGTH } from "../../src/Protocol/Limits.ts"
import { openStepMcp } from "./StepMcp.ts"

type Step = Pick<VendorStepRequest, "instructions" | "input" | "history" | "tools" | "results" | "images">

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
): Promise<NativeStepResult> => {
	signal.throwIfAborted()
	const engine = new AbortController()
	const parked = new AbortController()
	const active = AbortSignal.any([engine.signal, signal])
	const token = randomUUID()
	const names = new Map(registeredTools.map(({ alias, name }) => [alias, name]))
	const observed = Promise.withResolvers<NativeStepResult>()
	const mcp = await openStepMcp({
		token,
		tools: registeredTools.map(({ alias, name, description, parameters }) => ({
			name: alias,
			description: alias === name ? description : `Checkfu tool ${name}. ${description}`,
			parameters,
		})),
		call: async (alias, arguments_, requested) => {
			active.throwIfAborted()
			const name = names.get(alias)
			if (name === undefined) {
				throw new Error("The engine called an unavailable Checkfu tool.")
			}
			if (JSON.stringify(arguments_).length > MAX_TOOL_INPUT_JSON_LENGTH) {
				return {
					text: `The arguments to ${name} are over ${MAX_TOOL_INPUT_JSON_LENGTH} characters. Send a shorter call.`,
					isError: true,
				}
			}
			observed.resolve({ type: "tool_call", id: randomUUID(), name, arguments: arguments_ })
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
			prompt: managedStepPrompt(step),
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
		engine.abort()
		await task.catch(() => undefined)
		parked.abort()
		await mcp.close()
	}
}
