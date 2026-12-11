import * as Schema from "effect/Schema"
import { request as httpRequest } from "node:http"
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http"
import { NativeInlineToolResponse } from "../../src/Protocol/Native.ts"
import type { NativeInlineToolRequest } from "../../src/Protocol/Native.ts"
import { isTransientCallbackStatus, retryTransientCallback } from "./RelayRetry.ts"

class UnexpectedInlineRedirectError extends Error {
	constructor(status: number) {
		super(`Checkfu inline tool request received unexpected redirect ${status}.`)
		this.name = "UnexpectedInlineRedirectError"
	}
}

const decodeInlineResponse = Schema.decodeUnknownSync(
	Schema.fromJsonString(NativeInlineToolResponse),
	{ onExcessProperty: "error" },
)

export interface InlineToolRelay {
	readonly origin: string
	readonly token: string
}

const stripBrackets = (host: string): string =>
	host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host

const shouldBypassProxy = (hostname: string, noProxy: string | undefined): boolean => {
	if (noProxy === undefined || noProxy.trim() === "") {
		return false
	}
	const normalized = stripBrackets(hostname).toLowerCase()
	for (const rawEntry of noProxy.split(",")) {
		const entry = rawEntry.trim().toLowerCase()
		if (entry === "") {
			continue
		}
		if (entry === "*") {
			return true
		}
		const hostPart = entry.startsWith("[")
			? entry.slice(1, entry.indexOf("]") === -1 ? entry.length : entry.indexOf("]"))
			: entry.replace(/:\d+$/u, "")
		const bare = hostPart.startsWith(".") ? hostPart.slice(1) : hostPart
		if (bare === "") {
			continue
		}
		if (normalized === bare || normalized.endsWith(`.${bare}`)) {
			return true
		}
	}
	return false
}

const resolveHttpProxy = (target: URL, env: NodeJS.ProcessEnv): URL | undefined => {
	if (target.protocol !== "http:") {
		return undefined
	}
	const noProxy = env["no_proxy"] ?? env["NO_PROXY"]
	if (shouldBypassProxy(target.hostname, noProxy)) {
		return undefined
	}
	const raw = env["http_proxy"] ?? env["HTTP_PROXY"]
	if (raw === undefined || raw.trim() === "") {
		return undefined
	}
	try {
		const parsed = new URL(raw)
		return parsed.protocol === "http:" ? parsed : undefined
	} catch {
		return undefined
	}
}

const postInlineHttp = (
	target: URL,
	token: string,
	payload: string,
	signal: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly status: number; readonly body: string }> =>
	new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason)
			return
		}
		const proxy = resolveHttpProxy(target, env)
		const bodyBytes = Buffer.from(payload, "utf8")
		const headers: OutgoingHttpHeaders = {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"content-length": bodyBytes.byteLength,
		}
		let host: string
		let port: number
		let path: string
		if (proxy !== undefined) {
			host = stripBrackets(proxy.hostname)
			port = proxy.port === "" ? 80 : Number(proxy.port)
			path = target.href
			headers["host"] = target.host
			if (proxy.username !== "" || proxy.password !== "") {
				const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
				headers["proxy-authorization"] =
					`Basic ${Buffer.from(credentials, "utf8").toString("base64")}`
			}
		} else {
			host = stripBrackets(target.hostname)
			port = target.port === "" ? 80 : Number(target.port)
			path = `${target.pathname}${target.search}`
		}
		let settled = false
		const finish = (fn: () => void) => {
			if (settled) {
				return
			}
			settled = true
			signal.removeEventListener("abort", onAbort)
			fn()
		}
		// Use node:http with timeout: 0 (no undici 300s headersTimeout) so long-running
		// inline Checkfu tool calls wait for the full MCP relay timeout (305s) without
		// dropping the socket prematurely.
		const req = httpRequest(
			{
				host,
				port,
				method: "POST",
				path,
				headers,
				timeout: 0,
				agent: false,
			},
			(res) => {
				const status = res.statusCode ?? 0
				const resHeaders: IncomingHttpHeaders = res.headers
				if (status >= 300 && status < 400 && resHeaders.location !== undefined) {
					res.resume()
					finish(() => reject(new UnexpectedInlineRedirectError(status)))
					return
				}
				const chunks: Array<Buffer> = []
				res.on("data", (chunk: Buffer | string) => {
					chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)
				})
				res.on("end", () => {
					finish(() => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }))
				})
				res.on("error", (error) => {
					finish(() => reject(error))
				})
			},
		)
		const onAbort = () => {
			req.destroy(signal.reason instanceof Error ? signal.reason : new Error("Aborted"))
			finish(() => reject(signal.reason))
		}
		signal.addEventListener("abort", onAbort, { once: true })
		req.setTimeout(0)
		req.on("error", (error) => {
			finish(() => reject(error))
		})
		req.end(bodyBytes)
	})

export const executeInlineCheckfuTool = async (
	relay: InlineToolRelay,
	call: NativeInlineToolRequest,
	signal: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<NativeInlineToolResponse> => {
	const target = new URL("/checkfu-tool", relay.origin)
	const payload = JSON.stringify(call)
	const { status, body } = await retryTransientCallback(
		() => postInlineHttp(target, relay.token, payload, signal, env),
		{
			signal,
			isTransientResult: (response) => isTransientCallbackStatus(response.status),
			isRetryableError: (error) =>
				!signal.aborted &&
				!(error instanceof UnexpectedInlineRedirectError) &&
				!(error instanceof Error && error.name === "AbortError"),
		},
	)
	if (status === 404) {
		return { kind: "paused" }
	}
	if (status < 200 || status >= 300) {
		throw new Error(`Checkfu inline tool request failed with status ${status}.`)
	}
	return decodeInlineResponse(body)
}
