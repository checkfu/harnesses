import type { ConnectorEntry } from "../Harness/ConnectorCall.ts"

// Preserve the ranking of tool_search declarations saved before deferred discovery.
// The scorer previously shipped in @checkfu/integrations 0.0.4.

const maxSearchableChars = 4096

function splitCase(text: string): string {
	return text
		.replaceAll(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
		.replaceAll(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
}

interface Token {
	readonly word: string
	readonly stem: string
	readonly parts: ReadonlyArray<string>
}

const stopWords = new Set([
	"a",
	"an",
	"the",
	"to",
	"of",
	"for",
	"in",
	"on",
	"with",
	"and",
	"or",
	"by",
	"from",
	"my",
	"me",
	"please",
	"tool",
	"tools",
	"api",
])

function stem(word: string): string {
	for (const suffix of ["ing", "ed", "es", "s", "e"]) {
		if (!word.endsWith(suffix) || word.length - suffix.length < 3) {
			continue
		}
		if (suffix === "s" && word.endsWith("ss")) {
			return word
		}
		return word.slice(0, -suffix.length)
	}
	return word
}

function tokens(text: string): ReadonlyArray<Token> {
	const runs =
		text
			.slice(0, maxSearchableChars)
			.normalize("NFKC")
			.match(/[\p{L}\p{N}]+/gu) ?? []
	return runs.map((run) => ({
		word: run.toLowerCase(),
		stem: stem(run.toLowerCase()),
		parts: (
			splitCase(run)
				.toLowerCase()
				.match(/[\p{L}\p{N}]+/gu) ?? []
		).map(stem),
	}))
}

function fieldWords(text: string | undefined): ReadonlyArray<string> {
	return tokens(text ?? "").flatMap((token) => [token.stem, ...token.parts])
}

const synonymGroups = [
	["create", "add", "new", "make"],
	["update", "edit", "change", "modify", "set"],
	["delete", "remove"],
	["list", "get", "find", "search", "fetch", "read"],
	["send", "post"],
].map((group) => group.map(stem))

function synonyms(word: string): ReadonlyArray<string> {
	return (
		synonymGroups.find((group) => group.includes(word))?.filter((other) => other !== word) ?? []
	)
}

function hits(term: Token, available: ReadonlyArray<string>): boolean {
	const has = (word: string) => available.some((candidate) => candidate.startsWith(word))
	return has(term.stem) || (term.parts.length > 1 && term.parts.every(has))
}

function rankScored(tool: ConnectorEntry, exactName: string, query: ReadonlyArray<Token>): number {
	if (tool.name.toLowerCase() === exactName) {
		return Number.MAX_SAFE_INTEGER
	}
	const fields = [
		{ weight: 3, words: fieldWords(tool.name) },
		{ weight: 2, words: fieldWords(tool.title) },
		{ weight: 1, words: fieldWords(tool.description) },
	]
	let score = 0
	let matched = 0
	for (const term of query) {
		let best = 0
		for (const field of fields) {
			if (field.weight > best && hits(term, field.words)) {
				best = field.weight
			}
		}
		if (best === 0) {
			const alternatives = synonyms(term.stem).map((word) => ({ word, stem: word, parts: [word] }))
			for (const field of fields) {
				const weight = field.weight / 2
				if (weight > best && alternatives.some((alternative) => hits(alternative, field.words))) {
					best = weight
				}
			}
		}
		if (best > 0) {
			matched += 1
		}
		score += best
	}
	if (matched === 0) {
		return 0
	}
	return matched === query.length ? score + 2 : score
}

export function searchLegacyConnectors(
	tools: ReadonlyArray<ConnectorEntry>,
	query: string,
	offset: number,
	limit: number,
) {
	const exactName = query.trim().toLowerCase()
	const terms = tokens(query).filter((token) => !stopWords.has(token.word))
	const ranked = tools
		.flatMap((tool) => {
			const rank = rankScored(tool, exactName, terms)
			return rank > 0 ? [{ tool, rank }] : []
		})
		.sort((left, right) => right.rank - left.rank)
	return {
		items: ranked.slice(offset, offset + limit).map((entry) => entry.tool),
		total: ranked.length,
	}
}
