import type * as Workers from "@cloudflare/workers-types"

declare global {
	interface DurableObjectState<Props = unknown> {}
}

// Use the consumer's ambient declaration when present. Comparing it
// structurally with the module declaration expands the platform RPC types.
export type WorkerObjectState = [keyof DurableObjectState] extends [never]
	? Workers.DurableObjectState
	: DurableObjectState
