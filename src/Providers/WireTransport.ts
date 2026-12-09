import type { Api, Model, ProviderHeaders, StreamOptions } from "@earendil-works/pi-ai"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { createNoRedirectProviderFetch } from "./Fetch.ts"
import { observedProviderFetch } from "./RequestObserver.ts"
import { ownProperty } from "./Types.ts"
import type { WireFormat } from "./Types.ts"

export type WrappedStreamOverrides = Required<
	Pick<StreamOptions, "fetch" | "onProviderStreamEvent">
> & {
	readonly headers?: ProviderHeaders
}

export interface WireFormatOptions {
	readonly fetch?: typeof fetch
	readonly allowedOrigins?: ReadonlyArray<string>
	readonly expectedBaseUrl?: string
	readonly isolateSdkEnvHeaders?: boolean
}

const readAmbientProcessEnv = (name: string): string | undefined => {
	if (typeof process === "undefined" || typeof process.env !== "object" || process.env === null) {
		return undefined
	}
	const value = ownProperty(process.env, name)
	return typeof value === "string" && value.length > 0 ? value : undefined
}

const parseSdkCustomHeaderNames = (raw: string | undefined): ReadonlyArray<string> => {
	if (raw === undefined || raw.length === 0) {
		return []
	}
	const names: Array<string> = []
	for (const line of raw.split("\n")) {
		const colon = line.indexOf(":")
		if (colon > 0) {
			const name = line.slice(0, colon).trim()
			if (name.length > 0) {
				names.push(name)
			}
		}
	}
	return names
}

const sdkInheritedEnvHeaderNames = (format: WireFormat): ReadonlyArray<string> => {
	if (format === "anthropic-messages") {
		return parseSdkCustomHeaderNames(readAmbientProcessEnv("ANTHROPIC_CUSTOM_HEADERS"))
	}
	return [
		"OpenAI-Organization",
		"OpenAI-Project",
		...parseSdkCustomHeaderNames(readAmbientProcessEnv("OPENAI_CUSTOM_HEADERS")),
	]
}

interface SdkHeaderIsolationPlan {
	readonly headersOverride?: ProviderHeaders
	readonly suppressedLowerNames: ReadonlySet<string>
}

export const prepareSdkHeaderIsolation = (
	format: WireFormat,
	options: StreamOptions | undefined,
	wireOptions: WireFormatOptions | undefined,
): SdkHeaderIsolationPlan => {
	if (wireOptions?.isolateSdkEnvHeaders !== true) {
		return { suppressedLowerNames: new Set() }
	}
	const inherited = sdkInheritedEnvHeaderNames(format)
	if (inherited.length === 0) {
		return { suppressedLowerNames: new Set() }
	}
	const explicitActiveLower = new Set<string>()
	const existingHeaders = options?.headers
	if (existingHeaders !== undefined) {
		for (const [name, value] of Object.entries(existingHeaders)) {
			if (typeof value === "string") {
				explicitActiveLower.add(name.toLowerCase())
			}
		}
	}
	const suppressedNames: Array<string> = []
	const suppressedLowerNames = new Set<string>()
	for (const name of inherited) {
		const lower = name.toLowerCase()
		if (!explicitActiveLower.has(lower) && !suppressedLowerNames.has(lower)) {
			suppressedLowerNames.add(lower)
			suppressedNames.push(name)
		}
	}
	if (suppressedNames.length === 0) {
		return { suppressedLowerNames }
	}
	const mergedEntries: Array<readonly [string, string | null]> = []
	if (existingHeaders !== undefined) {
		for (const [name, value] of Object.entries(existingHeaders)) {
			mergedEntries.push([name, value])
		}
	}
	for (const name of suppressedNames) {
		mergedEntries.push([name, null])
	}
	return {
		headersOverride: Object.fromEntries(mergedEntries),
		suppressedLowerNames,
	}
}

const scrubHeadersFromFetch = (
	innerFetch: typeof fetch,
	suppressedLowerNames: ReadonlySet<string>,
): typeof fetch => {
	if (suppressedLowerNames.size === 0) {
		return innerFetch
	}
	const scrubbedFetch = (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	): Promise<Response> => {
		if (init?.headers === undefined) {
			return innerFetch(input, init)
		}
		const cleaned = new Headers(init.headers)
		for (const name of suppressedLowerNames) {
			cleaned.delete(name)
		}
		return innerFetch(input, { ...init, headers: cleaned })
	}
	return scrubbedFetch
}

const normalizeEndpointUrl = (
	raw: string,
): { readonly origin: string; readonly normalized: string } | null => {
	try {
		const parsed = new URL(raw)
		if (
			(parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
			parsed.origin === "null" ||
			parsed.username.length > 0 ||
			parsed.password.length > 0
		) {
			return null
		}
		const pathname = parsed.pathname.replace(/\/+$/, "")
		return {
			origin: parsed.origin,
			normalized: `${parsed.origin}${pathname}${parsed.search}${parsed.hash}`,
		}
	} catch {
		return null
	}
}

export const validateModelEndpoint = (
	model: Model<Api>,
	wireOptions: WireFormatOptions | undefined,
): string | null => {
	const allowedOrigins = wireOptions?.allowedOrigins
	const expectedBaseUrl = wireOptions?.expectedBaseUrl
	if (
		(allowedOrigins === undefined || allowedOrigins.length === 0) &&
		expectedBaseUrl === undefined
	) {
		return null
	}
	const actual = normalizeEndpointUrl(model.baseUrl)
	if (actual === null) {
		return `Refusing request for model "${model.id}": invalid base URL.`
	}
	if (
		allowedOrigins !== undefined &&
		allowedOrigins.length > 0 &&
		!allowedOrigins.includes(actual.origin)
	) {
		return `Refusing request for model "${model.id}" to disallowed origin ${actual.origin}; provider "${model.provider}" is pinned to ${allowedOrigins.join(", ")}.`
	}
	if (expectedBaseUrl !== undefined) {
		const expected = normalizeEndpointUrl(expectedBaseUrl)
		if (expected === null || actual.normalized !== expected.normalized) {
			return `Refusing request for model "${model.id}" to mismatched endpoint ${actual.normalized}; provider "${model.provider}" is registered for ${expected?.normalized ?? expectedBaseUrl}.`
		}
	}
	return null
}

export const resolveGuardedFetch = (
	model: Model<Api>,
	options: StreamOptions | undefined,
	wireOptions: WireFormatOptions | undefined,
	suppressedLowerNames: ReadonlySet<string>,
): typeof fetch =>
	scrubHeadersFromFetch(
		createNoRedirectProviderFetch(
			wireOptions?.expectedBaseUrl ?? model.baseUrl,
			observedProviderFetch(options, options?.fetch ?? wireOptions?.fetch ?? globalThis.fetch),
		),
		suppressedLowerNames,
	)

export const rejectedStream = (model: Model<Api>, errorMessage: string) => {
	const stream = createAssistantMessageEventStream()
	stream.push({
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage,
			timestamp: Date.now(),
		},
	})
	stream.end()
	return stream
}

export const mismatchedApiStream = (model: Model<Api>, expected: WireFormat) =>
	rejectedStream(model, `Model "${model.id}" uses API "${model.api}", expected "${expected}".`)
