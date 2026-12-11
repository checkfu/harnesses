import type * as Schema from "effect/Schema"
import type { AgentHarness } from "../Protocol/HarnessIds.ts"
import type { ModelUsageRecorder } from "../Pi/ModelUsageCalls.ts"
import type { HostConventions, HostConventionsOverrides } from "./Conventions.ts"
import { resolveHostConventions } from "./Conventions.ts"

export type HostToolDecision =
	| "allow"
	| "ask"
	| { readonly decision: "deny"; readonly reason: string }

export interface HostModelRoute {
	readonly provider: string
	readonly modelId: string
	readonly baseUrl?: string
}

export interface HostPolicy {
	readonly conventions: HostConventions
	readonly usage: ModelUsageRecorder
	readonly authorizeTool: (call: {
		readonly name: string
		readonly server?: string
		readonly arguments: Schema.JsonObject
	}) => HostToolDecision
	readonly resolveModelRoute: (input: {
		readonly harness: AgentHarness
		readonly provider: string
		readonly modelId: string
	}) => HostModelRoute
}

export interface StandaloneHostPolicyOptions {
	readonly conventions?: HostConventionsOverrides
	readonly usage?: ModelUsageRecorder
	readonly authorizeTool?: HostPolicy["authorizeTool"]
	readonly resolveModelRoute?: (input: {
		readonly harness: AgentHarness
		readonly provider: string
		readonly modelId: string
	}) => HostModelRoute | undefined
}

/**
 * Zero-billing usage recorder for standalone hosts that do not connect to
 * Checkfu's server-side usage ledger.
 */
export const noopModelUsageRecorder: ModelUsageRecorder = {
	begin: () => Promise.resolve(),
	settle: () => Promise.resolve(),
}

/**
 * Create a self-contained host policy with host-owned naming, approval,
 * model-routing, and usage hooks and zero dependency on Checkfu server policy.
 */
export const createStandaloneHostPolicy = (
	options: StandaloneHostPolicyOptions = {},
): HostPolicy => ({
	conventions: resolveHostConventions(options.conventions),
	usage: options.usage ?? noopModelUsageRecorder,
	authorizeTool: options.authorizeTool ?? (() => "allow"),
	resolveModelRoute: (input) =>
		options.resolveModelRoute?.(input) ?? {
			provider: input.provider,
			modelId: input.modelId,
		},
})

export {
	CHECKFU_HOST_CONVENTIONS,
	mcpToolNameFor,
	parseMcpToolName,
	resolveHostConventions,
} from "./Conventions.ts"
export type { HostConventions, HostConventionsOverrides, HostNativeHeaders } from "./Conventions.ts"
