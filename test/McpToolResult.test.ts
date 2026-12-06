import { expect, it } from "vitest"
import type * as Schema from "effect/Schema"
import { prepareMcpToolResult } from "../src/Harness/McpToolResult.ts"
import type { ToolResultFile } from "../src/Workspace/ToolResultFiles.ts"

const caption = (text: string) => ({ type: "text" as const, text })
const image = {
	type: "image" as const,
	mimeType: "image/gif",
	data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
}
const content = [caption("First caption"), image, caption("Second caption"), image]

it("keeps captions beside inline images while saving exact workspace files", async () => {
	const result = await prepareMcpToolResult(
		{ ok: true, content, isError: false },
		{ turn: 3, taskId: 7 },
		async (files) => {
			expect(
				files.map(({ name, content }) => [name, Buffer.from(content).toString("base64")]),
			).toEqual([
				["2.gif", image.data],
				["4.gif", image.data],
			])
			return true
		},
		true,
		() => true,
	)
	expect(result.content).toEqual(content)
	expect(result.preface).toEqual([
		caption("Tool result image: /workspace/.checkfu/tool-results/3/7/2.gif"),
		caption("Tool result image: /workspace/.checkfu/tool-results/3/7/4.gif"),
	])
	expect(result.isError).toBe(false)
})

it("keeps captions when saving the image files is refused", async () => {
	const result = await prepareMcpToolResult(
		{ ok: true, content, isError: false },
		{ turn: 3, taskId: 7 },
		async () => false,
		true,
		() => true,
	)
	expect(result).toEqual({
		preface: [caption("The tool result files could not be saved in the workspace.")],
		content: [caption("First caption"), caption("Second caption")],
		isError: true,
		truncated: true,
	})
})

const limit = 64
const fits = (text: string) => text.length <= limit
const prepare = async (parts: ReadonlyArray<string>, structuredContent?: Schema.Json) => {
	const saved: Array<ToolResultFile> = []
	const result = await prepareMcpToolResult(
		{
			ok: true,
			content: parts.map(caption),
			isError: false,
			...(structuredContent === undefined ? {} : { structuredContent }),
		},
		{ turn: 3, taskId: 7 },
		async (files) => {
			saved.push(...files)
			return true
		},
		false,
		fits,
	)
	return { result, saved }
}

it("keeps its own lines apart from the server's answer", async () => {
	const { result, saved } = await prepare(["one row"], { rows: 1 })
	expect(saved).toEqual([])
	expect(result).toEqual({
		preface: [caption('Structured tool result: {"rows":1}')],
		content: [caption("one row")],
		isError: false,
	})
})

it("saves text the model cannot see whole as content.txt", async () => {
	const text = ["a".repeat(40), "b".repeat(40)]
	const { result, saved } = await prepare(text)
	const path = "/workspace/.checkfu/tool-results/3/7/content.txt"
	expect(saved).toEqual([{ name: "content.txt", content: text.join("\n") }])
	expect(result).toEqual({
		preface: [caption(`Full tool result (81 bytes): ${path}`)],
		content: text.map(caption),
		isError: false,
		full: path,
	})
})

it("saves JSON the model cannot see whole as content.json", async () => {
	const text = JSON.stringify({ items: ["x".repeat(limit)] })
	const { result, saved } = await prepare([text])
	const path = "/workspace/.checkfu/tool-results/3/7/content.json"
	expect(saved).toEqual([{ name: "content.json", content: text }])
	expect(result.preface).toEqual([caption(`Full tool result (${text.length} bytes): ${path}`)])
	expect(result.full).toBe(path)
})

it("saves nothing for text exactly at the model limit", async () => {
	const { result, saved } = await prepare(["x".repeat(limit)])
	expect(saved).toEqual([])
	expect(result).toEqual({ preface: [], content: [caption("x".repeat(limit))], isError: false })
})
