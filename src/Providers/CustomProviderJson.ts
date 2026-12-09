export const CUSTOM_PROVIDERS_ENV = "CHECKFU_PROVIDERS"
export const CUSTOM_PROVIDER_CATALOG_ENV = "CHECKFU_PROVIDER_CATALOG"
export const CUSTOM_PROVIDER_SECRET_ENV_PREFIX = "CHECKFU_PROVIDER_SECRET_"
export const CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES = 5 * 1024
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/

const UTF8_ENCODER = new TextEncoder()

export class CustomProviderConfigError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "CustomProviderConfigError"
	}
}

export const utf8ByteLength = (value: string): number => UTF8_ENCODER.encode(value).byteLength

export interface AssertWorkerEnvByteLimitOptions {
	readonly maxBytes?: number
	readonly alreadyEncoded?: boolean
}

export const assertCloudflareWorkerEnvByteLimit = (
	envName: string,
	value: string,
	options?: AssertWorkerEnvByteLimitOptions,
): void => {
	const maxBytes = options?.maxBytes ?? CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES
	const bytes = utf8ByteLength(value)
	if (bytes > maxBytes) {
		const verb = options?.alreadyEncoded ? "encodes to" : "is"
		throw new CustomProviderConfigError(
			`${envName} ${verb} ${bytes} UTF-8 bytes, exceeding Cloudflare Workers' ${maxBytes}-byte environment variable limit. Reduce custom provider entries, headers, or model overrides and try again.`,
		)
	}
}

export const formatSafeJsonParseError = (envName: string, error: unknown): string => {
	const message = error instanceof Error ? error.message : ""
	const lineCol = /\bline\s+(\d+)\s+column\s+(\d+)\b/i.exec(message)
	if (lineCol !== null) {
		return `Invalid ${envName} JSON (line ${lineCol[1]}, column ${lineCol[2]}).`
	}
	const position = /\bposition\s+(\d+)\b/i.exec(message)
	if (position !== null) {
		return `Invalid ${envName} JSON (at position ${position[1]}).`
	}
	return `Invalid ${envName} JSON: check syntax (raw parser details omitted to avoid exposing manifest contents).`
}

/**
 * Scans already-validated RFC-8259 JSON text and rejects duplicate object members
 * (including Unicode-escaped equivalents such as `"\u0061cme"` vs `"acme"`) that
 * `JSON.parse` would otherwise collapse silently.
 */
export const assertNoDuplicateJsonKeys = (json: string, envName: string): void => {
	let index = 0
	const length = json.length

	const skipWhitespace = (): void => {
		while (index < length) {
			const code = json.charCodeAt(index)
			if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
				index += 1
			} else {
				break
			}
		}
	}

	const readString = (): string => {
		const start = index
		index += 1
		while (index < length) {
			const code = json.charCodeAt(index)
			if (code === 0x5c) {
				index += 2
				continue
			}
			if (code === 0x22) {
				index += 1
				const decoded: unknown = JSON.parse(json.slice(start, index))
				return typeof decoded === "string" ? decoded : ""
			}
			index += 1
		}
		return ""
	}

	const scanValue = (depth: number): void => {
		skipWhitespace()
		if (index >= length) {
			return
		}
		const ch = json[index]
		if (ch === "{") {
			index += 1
			skipWhitespace()
			const keys = new Set<string>()
			if (json[index] === "}") {
				index += 1
				return
			}
			while (index < length) {
				skipWhitespace()
				const key = readString()
				if (keys.has(key)) {
					throw new CustomProviderConfigError(
						depth === 0 && envName === CUSTOM_PROVIDERS_ENV
							? `Duplicate custom provider id "${key}".`
							: `Duplicate JSON property "${key}" in ${envName}.`,
					)
				}
				keys.add(key)
				skipWhitespace()
				if (json[index] === ":") {
					index += 1
				}
				scanValue(depth + 1)
				skipWhitespace()
				if (json[index] === ",") {
					index += 1
					continue
				}
				if (json[index] === "}") {
					index += 1
				}
				break
			}
			return
		}
		if (ch === "[") {
			index += 1
			skipWhitespace()
			if (json[index] === "]") {
				index += 1
				return
			}
			while (index < length) {
				scanValue(depth + 1)
				skipWhitespace()
				if (json[index] === ",") {
					index += 1
					continue
				}
				if (json[index] === "]") {
					index += 1
				}
				break
			}
			return
		}
		if (ch === '"') {
			readString()
			return
		}
		while (index < length) {
			const code = json.charCodeAt(index)
			if (
				code === 0x20 ||
				code === 0x09 ||
				code === 0x0a ||
				code === 0x0d ||
				code === 0x2c ||
				code === 0x7d ||
				code === 0x5d
			) {
				break
			}
			index += 1
		}
	}

	scanValue(0)
}

export const toObjectMap = (value: unknown): ReadonlyMap<string, unknown> | null =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? new Map(Object.entries(value))
		: null
