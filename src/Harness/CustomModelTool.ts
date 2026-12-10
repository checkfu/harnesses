import { clampThinkingLevel } from "@earendil-works/pi-ai/models"
import { decodeAgentTools } from "../Protocol/Connectors.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import type { ProviderRuntimeConfig } from "../Providers/Catalog.ts"
import { createProviderModels, modelPriceEvidence } from "../Providers/Runtime.ts"
import { MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH } from "../Protocol/CustomHarness.ts"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/Limits.ts"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { capOutputTokens } from "../Pi/PiContextBudget.ts"
import { recordModelRequests } from "../Pi/PiModelUsage.ts"
import { toolParameters } from "../Workspace/Tools.ts"
import type { WorkspaceTool } from "../Workspace/Tools.ts"
import {
	CUSTOM_MANAGED_MODEL_TOOL_NAME,
	declaresManagedModelTool,
} from "./AgentHarnessAdmission.ts"
import type { resolveCustomManagedModel } from "./AgentHarnessAdmission.ts"
import { harnessCapabilities } from "./Capabilities.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import type { ProviderUsageRecorder } from "./ProviderUsageReceipts.ts"
import { toolError } from "./ToolActions.ts"
import type { ManagedToolResult, makeHarnessToolActions } from "./ToolActions.ts"

const Prompt = Schema.Struct({ prompt: Schema.String.check(Schema.isMinLength(1)) })
const readPrompt = Schema.decodeUnknownOption(Prompt, { onExcessProperty: "error" })
const declaration: WorkspaceTool = {
	name: CUSTOM_MANAGED_MODEL_TOOL_NAME,
	description: "Generate text using the model selected for this Checkfu Session.",
	parameters: toolParameters(Prompt),
}

// A pinned Agent declaration takes precedence over the optional managed model tool.
const hasAgentTool = ({ tools }: HarnessTurnRequest): boolean =>
	tools !== undefined && declaresManagedModelTool(decodeAgentTools(tools))

export const withCustomModelTool = (options: {
	readonly tools: HarnessToolHost
	readonly actions: Pick<ReturnType<typeof makeHarnessToolActions>, "invoke">
	readonly config: ProviderRuntimeConfig
	readonly selection: NonNullable<ReturnType<typeof resolveCustomManagedModel>>
	readonly session: string
	readonly receipts: ProviderUsageRecorder
	readonly usesV2?: (operationId: string) => boolean
}): HarnessToolHost => {
	const { tools, actions, config, selection, session, receipts } = options
	const models = createProviderModels(config)
	const model = models.getModel(selection.provider, selection.id)
	const boundedModels = capOutputTokens(models)
	const cap = harnessCapabilities.custom.outputCap
	const generate = async (
		request: HarnessTurnRequest,
		arguments_: Schema.JsonObject,
		active: AbortSignal,
	): Promise<ManagedToolResult> => {
		const input = readPrompt(arguments_)
		if (Option.isNone(input)) {
			return toolError("This tool accepts one nonempty prompt.")
		}
		if (model === undefined || (await models.checkAuth(selection.provider)) === undefined) {
			return toolError("Configure deployment credentials for the selected model.")
		}
		const versionTwo = options.usesV2?.(request.operationId) === true
		const recorded = recordModelRequests(
			versionTwo ? boundedModels : models,
			session,
			() => request.turn,
			(model) => modelPriceEvidence(config, model),
			receipts,
		)
		const reasoning =
			request.effort === undefined ? undefined : clampThinkingLevel(model, request.effort)
		const response = await recorded.completeSimple(
			model,
			{ messages: [{ role: "user", content: input.value.prompt, timestamp: Date.now() }] },
			{
				signal: AbortSignal.any([active, AbortSignal.timeout(60_000)]),
				maxTokens: versionTwo
					? Math.min(model.maxTokens, cap.managedModelV2MaximumTokens)
					: cap.managedModelMaximumTokens,
				...(reasoning === undefined || reasoning === "off" ? {} : { reasoning }),
			},
		)
		if (response.stopReason !== "stop" && response.stopReason !== "length") {
			return toolError("The selected model did not complete the request.")
		}
		const fullText = response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("")
		if (fullText === "") {
			return toolError("The selected model returned no text.")
		}
		const text = truncateText(
			fullText,
			versionTwo ? MAX_TOOL_RESULT_TEXT_LENGTH : MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH,
		)
		return {
			content: [{ type: "text", text }],
			isError: false,
			...(response.stopReason === "length" || text !== fullText ? { truncated: true } : {}),
		}
	}
	return {
		list: async (request, signal) => {
			const offered = await tools.list(request, signal)
			return hasAgentTool(request) ? offered : [...offered, declaration]
		},
		call: (request, call, signal) =>
			call.name === declaration.name && !hasAgentTool(request)
				? actions.invoke(
						request,
						call,
						{
							name: declaration.name,
							server: "",
							awaits: null,
							workspace: true,
							execute: (arguments_, active) => generate(request, arguments_, active),
						},
						signal,
						request.repliesOnly === true ? "private" : undefined,
					)
				: tools.call(request, call, signal),
	}
}
