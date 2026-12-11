import { OpenApiBaseUrl } from "../Protocol/ProtocolSchemas.ts"
import * as Schema from "effect/Schema"

export const isOpenApiBaseUrl = Schema.is(OpenApiBaseUrl)

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

export const publicDocumentHost = (url: string): boolean => {
	if (!URL.canParse(url)) {
		return false
	}
	const host = new URL(url).hostname.toLowerCase().replace(/\.+$/u, "")
	return (
		!host.startsWith("[") &&
		!IPV4.test(host) &&
		host !== "metadata.azure.com" &&
		isOpenApiBaseUrl(`https://${host}/`)
	)
}

export const openApiBasePath = (url: URL): string => url.pathname.replace(/\/+$/u, "")
