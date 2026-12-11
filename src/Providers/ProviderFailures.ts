import type { AssistantMessage } from "@earendil-works/pi-ai"
import { appendAssistantMessageDiagnostic } from "@earendil-works/pi-ai/utils/diagnostics"
import { truncateText } from "../Protocol/TextBounds.ts"
import { findProvider } from "./Providers.ts"

export const PROVIDER_FAILURE_MESSAGE = "The model provider returned an error."

export const MAX_PROVIDER_FAILURE_TEXT_LENGTH = 500

type ProviderFailureType =
	| "model_rate_limited_error"
	| "model_overloaded_error"
	| "model_request_failed_error"
	| "billing_error"
	| "model_authentication_error"

export interface ProviderFailure {
	readonly error_type: ProviderFailureType
	readonly retryable: boolean
	readonly message: string
}

export interface ProviderFailureInput {
	readonly status?: number | undefined
	readonly errorMessage?: string | undefined
	readonly provider: string
}

const LEADING_STATUS = /^\s*(?:[^\n:]{0,80}?\((\d{3})\)\s*:|(\d{3})(?=[\s:]))/
const BILLING_TEXT =
	/credits?\b|billing|quota|insufficient[_ ](?:funds|balance)|payment[_ ]required/i
const RATE_LIMIT_BILLING_TEXT = /credits?\b|billing|insufficient_quota/i
const OVERLOADED_TEXT = /overloaded/i

const isHttpStatus = (status: number | undefined): status is number =>
	status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599

export const statusFromErrorMessage = (errorMessage: string | undefined): number | undefined => {
	const match = errorMessage === undefined ? null : LEADING_STATUS.exec(errorMessage)
	const status = Number(match?.[1] ?? match?.[2])
	return isHttpStatus(status) && status >= 400 ? status : undefined
}

const stripStatusPrefix = (text: string): string => text.replace(LEADING_STATUS, "")

const messageOf = (value: unknown): string | undefined => {
	if (typeof value !== "object" || value === null) {
		return undefined
	}
	const record = value as { readonly message?: unknown; readonly error?: unknown }
	if (typeof record.error === "string" && record.error.trim().length > 0) {
		return record.error
	}
	const nested = messageOf(record.error)
	if (nested !== undefined) {
		return nested
	}
	return typeof record.message === "string" && record.message.trim().length > 0
		? record.message
		: undefined
}

const parsedMessage = (text: string): string | undefined => {
	const start = text.indexOf("{")
	const end = text.lastIndexOf("}")
	if (start < 0 || end <= start) {
		return undefined
	}
	try {
		return messageOf(JSON.parse(text.slice(start, end + 1)))
	} catch {
		return undefined
	}
}

const bodyMessage = (text: string): string | undefined =>
	parsedMessage(text) ?? parsedMessage(text.split("\n", 1)[0] ?? "")

export const redactProviderErrorText = (errorMessage: string | undefined): string => {
	if (errorMessage === undefined) {
		return ""
	}
	const text = stripStatusPrefix(errorMessage)
	const chosen = bodyMessage(text) ?? text
	const redacted = chosen
		.replaceAll(/\bbearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
		.replaceAll(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}/g, "[redacted]")
		.replaceAll(/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
		.replaceAll(/\b([\w-]*key)=[^&\s"',;]+/gi, "$1=[redacted]")
		.replaceAll(/\b(https?:\/\/[^\s?#"']+)[?#][^\s"']*/gi, "$1")
		.replaceAll(/\s+/g, " ")
		.trim()
	return truncateText(redacted, MAX_PROVIDER_FAILURE_TEXT_LENGTH)
}

const failureKind = (
	status: number | undefined,
	text: string,
): Pick<ProviderFailure, "error_type" | "retryable"> => {
	if (status === 429) {
		return RATE_LIMIT_BILLING_TEXT.test(text)
			? { error_type: "billing_error", retryable: false }
			: { error_type: "model_rate_limited_error", retryable: true }
	}
	if (status === 402 || (status !== undefined && status < 500 && BILLING_TEXT.test(text))) {
		return { error_type: "billing_error", retryable: false }
	}
	if (status === 529 || (status === 503 && OVERLOADED_TEXT.test(text))) {
		return { error_type: "model_overloaded_error", retryable: true }
	}
	if (status === 401 || status === 403) {
		return { error_type: "model_authentication_error", retryable: false }
	}
	if (status === undefined) {
		if (BILLING_TEXT.test(text)) {
			return { error_type: "billing_error", retryable: false }
		}
		if (OVERLOADED_TEXT.test(text)) {
			return { error_type: "model_overloaded_error", retryable: true }
		}
		return { error_type: "model_request_failed_error", retryable: true }
	}
	return { error_type: "model_request_failed_error", retryable: status === 408 || status >= 500 }
}

export const classifyProviderFailure = (input: ProviderFailureInput): ProviderFailure => {
	const status = isHttpStatus(input.status)
		? input.status
		: statusFromErrorMessage(input.errorMessage)
	const text = redactProviderErrorText(input.errorMessage)
	const kind = failureKind(status, input.errorMessage ?? "")
	if (status === undefined && text.length === 0) {
		return { ...kind, message: PROVIDER_FAILURE_MESSAGE }
	}
	const name = findProvider(input.provider)?.name ?? input.provider
	const head = status === undefined ? `${name} request failed` : `${name} returned ${status}`
	return { ...kind, message: text.length === 0 ? `${head}.` : `${head}: ${text}` }
}

const PROVIDER_STATUS_DIAGNOSTIC = "checkfu.provider_status"
const PROVIDER_FAILURE_DIAGNOSTIC = "checkfu.provider_failure"

const FAILURE_TYPES: ReadonlySet<string> = new Set<ProviderFailureType>([
	"model_rate_limited_error",
	"model_overloaded_error",
	"model_request_failed_error",
	"billing_error",
	"model_authentication_error",
])

export const withProviderStatus = (message: AssistantMessage, status: number): void => {
	appendAssistantMessageDiagnostic(message, {
		type: PROVIDER_STATUS_DIAGNOSTIC,
		timestamp: Date.now(),
		details: { status },
	})
}

export const withProviderFailure = (message: AssistantMessage, failure: ProviderFailure): void => {
	appendAssistantMessageDiagnostic(message, {
		type: PROVIDER_FAILURE_DIAGNOSTIC,
		timestamp: Date.now(),
		details: { ...failure },
	})
}

const diagnosticDetails = (message: AssistantMessage, type: string) =>
	message.diagnostics?.findLast((diagnostic) => diagnostic.type === type)?.details

const isFailureType = (value: string): value is ProviderFailureType => FAILURE_TYPES.has(value)

const recordedFailure = (message: AssistantMessage): ProviderFailure | undefined => {
	const details = diagnosticDetails(message, PROVIDER_FAILURE_DIAGNOSTIC)
	const { error_type, retryable, message: text } = details ?? {}
	return typeof error_type === "string" &&
		isFailureType(error_type) &&
		typeof retryable === "boolean" &&
		typeof text === "string" &&
		text.length > 0
		? { error_type, retryable, message: text }
		: undefined
}

export const providerFailureOf = (message: AssistantMessage): ProviderFailure => {
	const recorded = recordedFailure(message)
	if (recorded !== undefined) {
		return recorded
	}
	const status = diagnosticDetails(message, PROVIDER_STATUS_DIAGNOSTIC)?.status
	return classifyProviderFailure({
		status: typeof status === "number" ? status : undefined,
		errorMessage: message.errorMessage,
		provider: message.provider,
	})
}

export const providerFailureStatus = (message: AssistantMessage): number | undefined => {
	for (const type of [PROVIDER_FAILURE_DIAGNOSTIC, PROVIDER_STATUS_DIAGNOSTIC]) {
		const status = diagnosticDetails(message, type)?.status
		if (typeof status === "number" && isHttpStatus(status)) {
			return status
		}
	}
	return statusFromErrorMessage(message.errorMessage)
}

/** Permanent failures keep no error text, so the durable retry never repeats them. */
export const settleProviderFailure = (message: AssistantMessage): void => {
	const failure = providerFailureOf(message)
	const status = providerFailureStatus(message)
	appendAssistantMessageDiagnostic(message, {
		type: PROVIDER_FAILURE_DIAGNOSTIC,
		timestamp: Date.now(),
		details: { ...failure, ...(status === undefined ? {} : { status }) },
	})
	if (!failure.retryable) {
		delete message.errorMessage
	}
}
