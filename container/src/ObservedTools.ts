import * as Schema from "effect/Schema"
import type { NativeObservedTool } from "../../src/Protocol/Native.ts"
import { reportObservedTool } from "./HarnessEnv.ts"

const isJsonObject = Schema.is(Schema.JsonObject)

export const serializeToolOutput = (value: unknown): string => {
	if (typeof value === "string") {
		return value
	}
	if (value === undefined || value === null) {
		return ""
	}
	try {
		return JSON.stringify(value) ?? ""
	} catch {
		return String(value)
	}
}

export const toObservedToolInput = (value: unknown, fallbackWrap = false): Schema.JsonObject => {
	if (isJsonObject(value)) {
		return value
	}
	return fallbackWrap ? { value: String(value ?? "") } : {}
}

export interface ObservedToolReporter {
	readonly record: (entry: NativeObservedTool) => Promise<void>
	readonly list: () => ReadonlyArray<NativeObservedTool>
	readonly flush: () => Promise<void>
}

export const createObservedToolReporter = (options: {
	readonly relay?: { readonly origin: string; readonly token: string }
	readonly signal?: AbortSignal
	readonly onObserved?: (entry: NativeObservedTool) => void | Promise<void>
}): ObservedToolReporter => {
	const entries: Array<NativeObservedTool> = []
	const pending: Array<Promise<void>> = []

	return {
		record: (entry) => {
			entries.push(entry)
			const task = (async () => {
				if (options.relay !== undefined) {
					await reportObservedTool(options.relay.origin, options.relay.token, entry, options.signal)
				}
				if (options.onObserved !== undefined) {
					await options.onObserved(entry)
				}
			})()
			pending.push(task)
			return task
		},
		list: () => entries,
		flush: async () => {
			await Promise.allSettled(pending)
		},
	}
}
