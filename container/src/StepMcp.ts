import { toNodeHandler } from "@modelcontextprotocol/node"
import { ResourceNotFoundError, Server, createMcpHandler } from "@modelcontextprotocol/server"
import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import type { NativeInlineToolContentPart, NativeTool } from "../../src/Protocol/Native.ts"

const MAX_REQUEST_BYTES = 64 * 1024
const argsSchema = Schema.decodeUnknownSync(Schema.JsonObject)
export const toolSchemaUri = "schema://checkfu/tools/"
const schemaPageCharacters = 4096

const schemaResource = (uri: string, tools: ReadonlyMap<string, typeof NativeTool.Type>) => {
	const path = uri.startsWith(toolSchemaUri) ? uri.slice(toolSchemaUri.length) : ""
	const [, name, position] = /^([A-Za-z0-9_-]+)(?:\/([1-9][0-9]*))?$/u.exec(path) ?? []
	const tool = name === undefined ? undefined : tools.get(name)
	if (tool === undefined) {
		throw new ResourceNotFoundError(uri)
	}
	const offset = position === undefined ? 0 : Number(position)
	const schema = JSON.stringify({
		name: tool.name,
		description: tool.description,
		inputSchema: { ...tool.parameters, type: "object" },
	})
	if (offset >= schema.length) {
		throw new ResourceNotFoundError(uri)
	}
	if (schema.length <= schemaPageCharacters && offset === 0) {
		return schema
	}
	let next = Math.min(offset + schemaPageCharacters, schema.length)
	const last = schema.charCodeAt(next - 1)
	if (last >= 0xd8_00 && last <= 0xdb_ff) {
		next -= 1
	}
	return JSON.stringify({
		schema_chunk: schema.slice(offset, next),
		next_uri: next === schema.length ? null : `${toolSchemaUri}${tool.name}/${next}`,
	})
}

export const openStepMcp = async (options: {
	readonly token: string
	readonly tools: ReadonlyArray<typeof NativeTool.Type>
	readonly exposeToolSchemas?: boolean
	readonly call: (
		name: string,
		arguments_: Schema.JsonObject,
		signal: AbortSignal,
		meta?: Schema.JsonObject,
	) => Promise<{
		readonly text: string
		readonly isError: boolean
		readonly content?: ReadonlyArray<NativeInlineToolContentPart>
	}>
}) => {
	const expected = Buffer.from(`Bearer ${options.token}`)
	const tools = new Map(options.tools.map((tool) => [tool.name, tool]))
	const mcp = createMcpHandler(
		() => {
			const server = new Server(
				{ name: "checkfu", version: "1" },
				{
					capabilities: { tools: {}, ...(options.exposeToolSchemas ? { resources: {} } : {}) },
				},
			)
			server.setRequestHandler("tools/list", () => ({
				tools: options.tools.map(({ name, description, parameters, readOnlyHint }) => ({
					name,
					description,
					inputSchema: { ...parameters, type: "object" },
					...(readOnlyHint === true ? { annotations: { readOnlyHint: true } } : {}),
				})),
			}))
			if (options.exposeToolSchemas) {
				server.setRequestHandler("resources/list", () => ({ resources: [] }))
				server.setRequestHandler("resources/read", ({ params: { uri } }) => ({
					contents: [{ uri, mimeType: "application/json", text: schemaResource(uri, tools) }],
				}))
			}
			server.setRequestHandler("tools/call", async ({ params }, context) => {
				if (!tools.has(params.name)) {
					return { content: [{ type: "text", text: "Tool unavailable." }], isError: true }
				}
				const meta = Schema.is(Schema.JsonObject)(params._meta) ? params._meta : undefined
				const returned = await options.call(
					params.name,
					argsSchema(params.arguments ?? {}),
					context.mcpReq.signal,
					meta,
				)
				const content =
					returned.content !== undefined && returned.content.length > 0
						? returned.content.map((part) =>
								part.type === "image"
									? { type: "image" as const, data: part.data, mimeType: part.mimeType }
									: { type: "text" as const, text: part.text },
							)
						: [{ type: "text" as const, text: returned.text }]
				return { content, isError: returned.isError }
			})
			return server
		},
		{ maxRequestBodySize: MAX_REQUEST_BYTES },
	)
	const serveMcp = toNodeHandler(mcp, { maxRequestBodySize: MAX_REQUEST_BYTES })
	const server = createServer((request, response) => {
		const supplied = Buffer.from(request.headers.authorization ?? "")
		if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
			response.writeHead(401).end()
			return
		}
		if (request.url !== "/mcp" || request.method !== "POST") {
			response.writeHead(405).end()
			return
		}
		void serveMcp(
			{
				method: request.method,
				url: request.url,
				headers: request.headers,
				[Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
			},
			response,
		).catch(() => response.destroy())
	})
	let port: number
	try {
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("The Checkfu MCP listener did not bind a port.")
		}
		port = address.port
	} catch (error) {
		server.close()
		await mcp.close()
		throw error
	}
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		close: async () => {
			try {
				await mcp.close()
			} finally {
				await new Promise<void>((resolve, reject) => {
					server.close((error) => (error === undefined ? resolve() : reject(error)))
					server.closeAllConnections()
				})
			}
		},
	}
}
