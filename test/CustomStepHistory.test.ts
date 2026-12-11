import { expect, it } from "vitest"
import { rememberToolHistory } from "../src/Harness/CustomStepHistory.ts"
import type { StepRequest } from "../src/Harness/SteppedHarness.ts"

const scope = "a".repeat(64)
const step: StepRequest = {
	session_id: "sess_fixture",
	operation_id: "turn:1",
	step: 2,
	model: "fixture",
	system: null,
	input: "Read the report.",
	tools: [{ name: "read", description: "Read the report.", parameters: {} }],
	history: [],
	tool_results: [
		{ name: "read", id: "read", arguments: {}, text: "Report read.", is_error: false },
	],
}

const fixture = () => {
	const data = new Map<string, unknown>()
	return {
		data,
		kv: {
			get: <A>(key: string) => data.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				data.set(key, value)
			},
		},
	}
}

it("bounds the retained tool journal to the most recent 16 eligible turns", () => {
	const { data, kv } = fixture()
	for (let turn = 1; turn <= 25; turn++) {
		rememberToolHistory(kv, turn, scope, step)
	}
	const records = [...data.values()]
	expect(records).toHaveLength(1)
	expect(records[0]).toMatchObject(
		Array.from({ length: 16 }, (_, index) => ({ turn: index + 10, scopeDigest: scope })),
	)
})

it("bounds the journal bytes and marks text-only history after omitting an image", () => {
	const { data, kv } = fixture()
	const imageStep = {
		...step,
		tool_results: [
			{
				name: "read",
				id: "read",
				arguments: {},
				is_error: false,
				text: "a".repeat(16_000),
				content: [{ type: "image", media_type: "image/png", data: "iVBORw==" }],
			},
		],
	} as const
	for (let turn = 1; turn <= 20; turn++) {
		rememberToolHistory(kv, turn, scope, imageStep)
	}
	const records = [...data.values()]
	expect(records).toHaveLength(1)
	expect(new TextEncoder().encode(JSON.stringify(records[0])).length).toBeLessThanOrEqual(
		128 * 1024,
	)
	expect(records[0]).toMatchObject(Array.from({ length: 8 }, (_, index) => ({ turn: index + 13 })))
	expect(JSON.stringify(records[0])).not.toContain("iVBORw==")
	expect(records[0]).toMatchObject(
		Array.from({ length: 8 }, () => ({ toolResults: [{ truncated: true }] })),
	)
})
