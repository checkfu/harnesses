import * as Schema from "effect/Schema"
import type { DurableObjectStorage } from "@cloudflare/workers-types"
import type { ModelUsage } from "../Protocol/SessionFields.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"

export const ToolLimitMarker = Schema.Literal(true)

export const TOOL_LIMIT_MESSAGE = "The harness reached its tool call limit."

export const toolLimitFailure = (usage?: ModelUsage) =>
	failedHarnessTurn("tool_limit", TOOL_LIMIT_MESSAGE, false, usage)

const key = (operationId: string) => `harness-tool-limit:${operationId}`

export const toolLimitLog = (kv: Pick<DurableObjectStorage["kv"], "get" | "put">) => {
	return {
		reached: (operationId: string) => kv.get(key(operationId)) === true,
		mark: (operationId: string) => kv.put(key(operationId), true),
	}
}
