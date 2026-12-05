import * as Schema from "effect/Schema"
import { ModelRequestCost, NonEmptyString, PositiveInt } from "@checkfu/sdk/Schemas"
import { TokenCounts, UsageJson } from "./Usage.ts"

export const ModelSpendStopReason = Schema.Literals(["budget_reached", "budget_unavailable"])

export const beginModelUsageInput = {
	session_id: NonEmptyString,
	request_id: NonEmptyString,
	turn: PositiveInt,
	provider: NonEmptyString,
	model: NonEmptyString,
	pricing_json: UsageJson,
}

export const settleModelUsageInput = {
	session_id: NonEmptyString,
	request_id: NonEmptyString,
	usage_known: Schema.Boolean,
	close_unadmitted: Schema.optionalKey(Schema.Literal(true)),
	cost: ModelRequestCost,
	...TokenCounts,
}
