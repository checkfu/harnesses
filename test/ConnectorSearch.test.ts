import { describe, expect, it } from "@effect/vitest"
import { searchConnectors } from "../src/Harness/ConnectorSearch.ts"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../src/Protocol/SessionFields.ts"

const connections = [{ name: "design", status: "listed" as const }]
const tools = [
	{ name: "mcp__design__list_artboards", description: "Show every artboard." },
	{ name: "mcp__design__update_styles", title: "Update styles", description: "Change text styles." },
	{ name: "mcp__design__create_artboard", title: "Create artboard", description: "Add an artboard." },
	{ name: "mcp__github__createIssue", description: "Open an issue in a GitHub repository." },
]
const search = (query: string, options: { limit?: number; offset?: number } = {}) =>
	JSON.parse(searchConnectors({ tools, connections }, { query, ...options }).text) as {
		items: ReadonlyArray<{ name: string; description: string }>
		message?: string
		nextOffset: number | null
	}

describe("tool_search", () => {
	it("returns ranked partial matches best first", () => {
		expect(search("make a new artboard").items.map(({ name }) => name)).toEqual([
			"mcp__design__create_artboard",
			"mcp__design__list_artboards",
			"mcp__github__createIssue",
		])
		expect(search("Emulated GitHub createIssue").items[0]?.name).toBe("mcp__github__createIssue")
		expect(search("update styles").items[0]?.name).toBe("mcp__design__update_styles")
		expect(search("design").items).toHaveLength(3)
	})

	it("tells the model how to search again when nothing matches", () => {
		const result = search("weather forecast")
		expect(result.items).toEqual([])
		expect(result.nextOffset).toBeNull()
		expect(result.message).toBe(
			"No matching tools found. Search with one or two keywords from the tool's purpose, or a server name to list its tools.",
		)
		expect(search("artboard").message).toBeUndefined()
	})

	it("stops adding items at the result byte cap and pages from there", () => {
		const large = Array.from({ length: 32 }, (_, index) => ({
			name: `mcp__bulk__search_${index}_${"x".repeat(1000)}`,
			description: "y".repeat(1000),
		}))
		const result = searchConnectors(
			{ tools: large, connections: [] },
			{ query: "search", limit: 32 },
		)
		const parsed = JSON.parse(result.text) as { items: ReadonlyArray<unknown>; nextOffset: number }
		expect(new TextEncoder().encode(result.text).byteLength).toBeLessThanOrEqual(
			MAX_TOOL_RESULT_TEXT_LENGTH,
		)
		expect(parsed.items.length).toBeGreaterThan(0)
		expect(parsed.items.length).toBeLessThan(32)
		expect(parsed.nextOffset).toBe(parsed.items.length)
		expect(result.names).toHaveLength(parsed.items.length)
	})
})
