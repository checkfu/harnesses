import * as Schema from "effect/Schema"
import { HarnessImage } from "../../Protocol/ImageInput.ts"
import type { PublishedTurn } from "../../Protocol/PublishedTurn.ts"
import type { AgentEffort } from "../../Protocol/ModelEffort.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../../Protocol/SessionFields.ts"
import { truncateText } from "../../Protocol/TextBounds.ts"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import {
	DeepSeekImageAdmissionError,
	openDeepSeekSession,
} from "@checkfu/deepseek-durable-objects/engine"
import type {
	DeepSeekImagesBinding,
	DeepSeekReasoningEffort,
	DeepSeekStorage,
} from "@checkfu/deepseek-durable-objects/engine"
import { modelToolText } from "../HarnessTools.ts"
import type { HarnessToolHost, HarnessToolOutcome } from "../HarnessTools.ts"
import {
	failedDriver,
	failedHarnessTurn,
	interruptedTurn,
	rejectedModelCredential,
} from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import type { HarnessTurnRequest } from "../TurnContract.ts"
import type { StartRuntimePreview } from "../TurnPreviews.ts"
import { modelRequestsForTurn } from "./RequestUsage.ts"
import type { makeDeepSeekReceipts } from "./RequestUsage.ts"
import type { ProviderTransport } from "../ProviderTransport.ts"
import { toolLimitFailure } from "../ToolLimit.ts"
import type { WorkspaceToolCall } from "../../Workspace/Tools.ts"

const isHarnessImage = Schema.is(HarnessImage)

const providerEffort = {
	low: "low",
	medium: "high",
	high: "high",
	xhigh: "max",
	max: "max",
} as const satisfies Record<AgentEffort, DeepSeekReasoningEffort>

const fetchConfiguredMessages =
	(transport: ProviderTransport): typeof fetch =>
	(input, init) => {
		const request = new Request(input, init)
		if (request.method !== "POST" || request.url !== transport.endpoint.href) {
			throw new Error("The DeepSeek request did not match its configured Messages endpoint.")
		}
		const headers = new Headers(transport.headers)
		headers.set("content-type", "application/json")
		return (transport.fetch ?? fetch)(new Request(request, { headers, redirect: "manual" }))
	}

const deepSeekToolResult = ({
	result,
	truncated,
}: Extract<HarnessToolOutcome, { kind: "result" }>) => {
	const attachments = result.content.flatMap((part) =>
		part.type === "image" ? [{ media_type: part.mimeType, data: part.data }] : [],
	)
	const images = attachments.filter(isHarnessImage)
	const text = modelToolText(result, truncated)
	const unsupported = images.length !== attachments.length
	return {
		kind: "result" as const,
		text: unsupported
			? [text, "[Unsupported tool result image.]"].filter(Boolean).join("\n")
			: text,
		isError: result.isError || unsupported,
		...(images.length === 0 ? {} : { images }),
	}
}

export const openDeepSeek = async (options: {
	readonly ctx: { readonly storage: DeepSeekStorage }
	readonly first: HarnessTurnRequest
	readonly publishedSeed?: ReadonlyArray<PublishedTurn>
	readonly tools: HarnessToolHost
	readonly recoverTool: (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
	) => Promise<Extract<HarnessToolOutcome, { kind: "result" }> | undefined>
	readonly toolLimitReached: (operationId: string) => boolean
	readonly startPreview?: StartRuntimePreview
	readonly apiKey: string | null
	readonly baseUrl: string | null
	readonly imagesBinding?: DeepSeekImagesBinding
	readonly maxInputImages?: number
	readonly modelFetch?: typeof fetch
	readonly transport?: ProviderTransport
	readonly usage: {
		readonly session: string
		readonly receipts: ReturnType<typeof makeDeepSeekReceipts>
	}
}): Promise<HarnessTurnDriver> => {
	const { first, tools, usage } = options
	const provider = first.provider
	const modelFetch =
		options.transport === undefined
			? options.modelFetch
			: fetchConfiguredMessages(options.transport)
	const gatewayBase = options.transport?.endpoint.href.replace(/\/v1\/messages$/u, "")
	await usage.receipts.recover()
	const baseUrl = gatewayBase ?? options.baseUrl
	if (baseUrl === null && provider !== "deepseek" && provider !== "openrouter") {
		return failedDriver(
			"missing_credentials",
			"Configure the Messages gateway for this DeepSeek model.",
		)
	}
	const session = await openDeepSeekSession({
		storage: options.ctx.storage,
		sessionId: "checkfu",
		includeReasoning: true,
		first,
		...(options.imagesBinding === undefined ? {} : { imagesBinding: options.imagesBinding }),
		...(options.maxInputImages === undefined ? {} : { maxInputImages: options.maxInputImages }),
		...(options.publishedSeed === undefined ? {} : { publishedSeed: options.publishedSeed }),
		...(options.startPreview === undefined ? {} : { startPreview: options.startPreview }),
		tools: {
			list: (request, signal) => tools.list(request, signal),
			call: async (request, call, signal) => {
				const outcome = await tools.call(request, call, signal)
				if (outcome.kind === "paused") return outcome
				return deepSeekToolResult(outcome)
			},
			recover: async (request, call, signal) => {
				const outcome = await options.recoverTool(request, call, signal)
				return outcome === undefined ? undefined : deepSeekToolResult(outcome)
			},
		},
		apiKey: options.apiKey,
		baseUrl,
		...(modelFetch === undefined ? {} : { fetchUpstream: modelFetch }),
		modelRequests: (request, active) =>
			modelRequestsForTurn({
				...usage,
				turn: request.turn,
				provider,
				model: request.modelId,
				active,
				toolLimitReached: () => options.toolLimitReached(request.operationId),
			}),
	})
	return {
		submit: async (request, signal) => {
			const turn =
				request.effort === undefined
					? request
					: { ...request, reasoningEffort: providerEffort[request.effort] }
			try {
				await session.submit(turn, signal)
			} catch (error) {
				if (!(error instanceof DeepSeekImageAdmissionError)) throw error
				return failedHarnessTurn(error.code, error.message)
			}
		},
		abort: session.abort,
		alarm: async () => {},
		settle: async (request, signal) => {
			const result = await session.settle(request, signal)
			if (result === null) {
				return null
			}
			switch (result.kind) {
				case "missing-credentials":
					return failedHarnessTurn(
						"missing_credentials",
						provider === "openrouter"
							? "Set OPENROUTER_API_KEY to run this DeepSeek model."
							: provider === "deepseek"
								? "Set DEEPSEEK_API_KEY to run this DeepSeek model."
								: "Configure the Messages gateway for this DeepSeek model.",
						true,
					)
				case "interrupted":
					return interruptedTurn
				case "failed": {
					if (options.toolLimitReached(request.operationId)) return toolLimitFailure(result.usage)
					if (result.error.code === "AUTH") return rejectedModelCredential(result.usage)
					const message =
						result.error.code === "MODEL_ERROR"
							? "DeepSeek could not complete the turn."
							: result.error.message
					return failedHarnessTurn("deepseek_turn_failed", message, false, result.usage)
				}
				case "paused":
					return { ok: "paused", calls: result.calls, model_usage: result.usage }
				case "refused":
					return {
						ok: true,
						reply: {
							thinking: null,
							text: result.text,
							...result.usage,
							stop_reason: { type: "refusal" },
						},
					}
				case "finished": {
					const { text, startedAt, outputLimited, reasoningText } = result
					const bounded = truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
					return {
						ok: true,
						reply: {
							...(startedAt === undefined ? {} : { response_started_at: startedAt }),
							thinking:
								reasoningText === undefined
									? null
									: truncateText(reasoningText, MAX_THINKING_TEXT_LENGTH),
							text: bounded,
							...(outputLimited || bounded !== text ? { truncated: true } : {}),
							...result.usage,
							stop_reason: { type: "end_turn" },
						},
					}
				}
			}
		},
	}
}
