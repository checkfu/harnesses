import { createServer } from "node:http"
import { PassThrough } from "node:stream"
import { Dispatcher1Wrapper, MockAgent } from "undici"
import { expect, it } from "vitest"
import { createNoRedirectProviderFetch } from "../../src/Providers/Runtime.ts"

it.skipIf("Bun" in globalThis)(
	"preserves Node fetch routing, keepalive, headers, and streaming parity in the redirect guard",
	async () => {
		const directReceived: Array<{
			readonly authorization: string | undefined
			readonly header: string | undefined
			readonly contentType: string | undefined
			readonly contentLength: string | undefined
			readonly transferEncoding: string | undefined
			readonly body: string
		}> = []
		const directServer = createServer((req, res) => {
			const chunks: Array<Buffer> = []
			req.on("data", (chunk: Buffer) => {
				chunks.push(chunk)
			})
			req.on("end", () => {
				const rawHeader = req.headers["x-provider-test"]
				directReceived.push({
					authorization: req.headers.authorization,
					header: typeof rawHeader === "string" ? rawHeader : undefined,
					contentType: req.headers["content-type"],
					contentLength: req.headers["content-length"],
					transferEncoding: req.headers["transfer-encoding"],
					body: Buffer.concat(chunks).toString("utf8"),
				})
				res.writeHead(200, { "content-type": "text/plain" })
				res.end("from-direct")
			})
		})
		await new Promise<void>((resolve) => {
			directServer.listen(0, "127.0.0.1", () => resolve())
		})
		const directPort = (directServer.address() as { port: number }).port
		const directBaseUrl = `http://127.0.0.1:${directPort}/v1`
		const directRequestUrl = `${directBaseUrl}/responses`
		const mocks = new MockAgent()
		mocks.disableNetConnect()
		const dispatcher = new Dispatcher1Wrapper(mocks)
		try {
			const realGuardedFetch = createNoRedirectProviderFetch(directBaseUrl)
			const provider = mocks.get(new URL(directBaseUrl).origin)
			const transportInit = {
				method: "POST",
				headers: { "x-provider-test": "transport-routing" },
				body: JSON.stringify({ input: "routed" }),
				keepalive: false,
				redirect: "follow",
				dispatcher,
			} satisfies RequestInit & { readonly dispatcher: Dispatcher1Wrapper }
			provider
				.intercept({ path: "/v1/responses", method: "POST", headers: transportInit.headers })
				.reply(200, "from-configured-transport", {
					headers: { "content-type": "text/plain" },
				})

			const routedResponse = await realGuardedFetch(directRequestUrl, transportInit)
			expect(routedResponse.status).toBe(200)
			expect(await routedResponse.text()).toBe("from-configured-transport")
			expect(directReceived).toHaveLength(0)

			provider.intercept({ path: "/v1/responses" }).reply(302, "", {
				headers: { location: "https://example.invalid/redirected" },
			})
			const redirectInit = {
				redirect: "follow",
				dispatcher,
			} satisfies RequestInit & { readonly dispatcher: Dispatcher1Wrapper }
			await expect(realGuardedFetch(directRequestUrl, redirectInit)).rejects.toThrow(/redirect/i)
			mocks.assertNoPendingInterceptors()
			expect(directReceived).toHaveLength(0)

			const directKeepaliveRes = await fetch(directRequestUrl, {
				method: "POST",
				headers: { "x-provider-test": "keepalive" },
				body: "hello",
				keepalive: true,
			})
			const directKeepaliveObserved = directReceived.at(-1)
			const guardedKeepaliveRes = await realGuardedFetch(directRequestUrl, {
				method: "POST",
				headers: { "x-provider-test": "keepalive" },
				body: "hello",
				keepalive: true,
			})
			const guardedKeepaliveObserved = directReceived.at(-1)
			expect(guardedKeepaliveRes.status).toBe(directKeepaliveRes.status)
			expect(await guardedKeepaliveRes.text()).toBe(await directKeepaliveRes.text())
			expect(guardedKeepaliveObserved).toEqual(directKeepaliveObserved)
			expect(guardedKeepaliveObserved).toMatchObject({
				header: "keepalive",
				contentLength: "5",
				transferEncoding: undefined,
				body: "hello",
			})

			const clearedHeadersRes = await realGuardedFetch(directRequestUrl, {
				method: "POST",
				headers: {},
				body: "no-auth",
			})
			expect(clearedHeadersRes.status).toBe(200)
			expect(await clearedHeadersRes.text()).toBe("from-direct")
			expect(directReceived.at(-1)?.authorization).toBeUndefined()

			const multipartForm = new FormData()
			multipartForm.set("payload", "multipart-payload")
			const multipartRes = await realGuardedFetch(new URL(directRequestUrl), {
				method: "POST",
				headers: { "x-provider-test": "multipart" },
				body: multipartForm,
				redirect: "follow",
			})
			expect(multipartRes.status).toBe(200)
			expect(await multipartRes.text()).toBe("from-direct")
			const receivedMultipart = directReceived.at(-1)
			expect(receivedMultipart?.header).toBe("multipart")
			const boundaryMatch = receivedMultipart?.contentType?.match(
				/^multipart\/form-data;\s*boundary=(.+)$/i,
			)
			expect(boundaryMatch?.[1]).toBeTruthy()
			expect(receivedMultipart?.body).toContain(`--${boundaryMatch?.[1] ?? ""}`)
			expect(receivedMultipart?.body).toContain("multipart-payload")

			const countBeforeRequestReject = directReceived.length
			const rejectedReq = new Request(directRequestUrl, {
				method: "POST",
				body: "must-not-send",
			})
			await expect(realGuardedFetch(rejectedReq)).rejects.toThrow(
				/only URL strings and URL instances/i,
			)
			expect(rejectedReq.bodyUsed).toBe(false)

			class CredentialedKeepaliveRequest extends Request {
				constructor(input: string, init?: RequestInit) {
					const headers = new Headers(init?.headers)
					if (!headers.has("authorization")) {
						headers.set("authorization", "Bearer subclass-default-secret")
					}
					super(input, { keepalive: true, ...init, headers })
				}
			}
			const credentialedReq = new CredentialedKeepaliveRequest(directRequestUrl, {
				method: "POST",
				body: "subclass-payload",
			})
			await expect(
				realGuardedFetch(credentialedReq, { headers: {}, keepalive: true }),
			).rejects.toThrow(/only URL strings and URL instances/i)
			expect(credentialedReq.bodyUsed).toBe(false)
			expect(directReceived).toHaveLength(countBeforeRequestReject)

			const uploadStream = new PassThrough()
			const uploadError = new Error("upload destroyed before response")
			const transportError = new Error("transport failed after upload destroy")
			const observedStreamErrors: Array<Error> = []
			let listenerCountAtTransport = -1
			const guardedNodeStreamTransport = createNoRedirectProviderFetch(
				directBaseUrl,
				async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
					const forwardedBody = init?.body as unknown as PassThrough
					expect(forwardedBody).toBe(uploadStream)
					listenerCountAtTransport = forwardedBody.listenerCount("error")
					forwardedBody.destroy(uploadError)
					forwardedBody.on("error", (error: Error) => {
						observedStreamErrors.push(error)
					})
					throw transportError
				},
			)
			await expect(
				guardedNodeStreamTransport(directRequestUrl, {
					method: "POST",
					body: uploadStream as unknown as BodyInit,
				}),
			).rejects.toThrow("transport failed after upload destroy")
			await new Promise<void>((resolve) => {
				setImmediate(resolve)
			})
			expect(listenerCountAtTransport).toBe(0)
			expect(observedStreamErrors).toEqual([uploadError])
		} finally {
			directServer.close()
			await dispatcher.close()
		}
	},
)
