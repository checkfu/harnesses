import * as Hex from "effect/encoding/Hex"

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"])
const encoder = new TextEncoder()

export const customEndpointDigest = async (endpoint: string) =>
	Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(endpoint))))

export const isCustomHarnessToken = (token: string): boolean =>
	/^[a-zA-Z0-9._~-]{16,256}$/u.test(token)

export const parseCustomHarnessEndpoint = (
	raw: string,
	{ allowLoopbackHttp = false }: { readonly allowLoopbackHttp?: boolean } = {},
): string | null => {
	const endpoint = raw.trim()
	const url = endpoint.length <= 2048 && URL.canParse(endpoint) ? new URL(endpoint) : null
	if (
		url === null ||
		!(
			url.protocol === "https:" ||
			(allowLoopbackHttp && url.protocol === "http:" && loopbackHosts.has(url.hostname))
		) ||
		url.username !== "" ||
		url.password !== "" ||
		url.href.includes("?") ||
		url.href.includes("#")
	) {
		return null
	}
	return url.href
}
