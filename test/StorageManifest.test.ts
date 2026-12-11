import { CHECKFU_PI_DOCS, SettledUsage } from "../src/Pi/PiDocRegistry.ts"
import { piDocPersistedSchema } from "../src/Pi/PiDocStorage.ts"
import { harnessStorageManifest } from "../src/Host/StorageManifest.ts"
import type { HarnessStorageShape } from "../src/Host/StorageManifest.ts"
import { expect, it } from "@effect/vitest"
import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"

const storedSamples = (
	shape: HarnessStorageShape,
	count: number,
): Effect.Effect<ReadonlyArray<unknown>> =>
	Arbitrary.sampleEffect(Arbitrary.schema(shape.schema), { count, seed: shape.id }).pipe(
		Effect.flatMap((values) =>
			Effect.forEach(values, (value) =>
				Schema.encodeUnknownEffect(Schema.toCodecJson(shape.schema))(value),
			),
		),
		Effect.orDie,
	)

const rejects = (shape: HarnessStorageShape, stored: unknown) =>
	Effect.map(
		Effect.exit(Schema.decodeUnknownEffect(Schema.toCodecJson(shape.schema))(stored)),
		Exit.isFailure,
	)

const piDocShapeId = (kind: string) => `pi-doc:${kind}`

it("lists each declared Pi document once", () => {
	const registered = harnessStorageManifest
		.filter(({ kind }) => kind === "pi-doc")
		.map(({ id }) => id)
	expect(registered).toEqual(
		CHECKFU_PI_DOCS.map(({ token }) => piDocShapeId(token.definition.kind)),
	)
	expect(new Set(harnessStorageManifest.map(({ id }) => id)).size).toBe(
		harnessStorageManifest.length,
	)
	expect(Object.isFrozen(harnessStorageManifest)).toBe(true)
})

it("round-trips tool receipts and parked custom steps written by Harnesses 0.0.32", () => {
	const call = {
		type: "tool_call",
		id: "existing_tool",
		name: "lookup_file",
		arguments: { path: "retained.txt" },
	}
	const records = [
		{
			id: "harness-record:native-step-receipt",
			stored: {
				id: "117bd72b-dc39-42d7-917a-277756a9e0c0",
				result: { ...call, thinking: "Context from the previous worker" },
			},
		},
		{
			id: "harness-record:custom-step-v2",
			stored: {
				status: "started",
				v2: {
					status: "paused",
					progress: {
						prompt: {
							session_id: "old_session",
							operation_id: "old_operation",
							model: "scripted",
							system: null,
							input: "Look up my file",
							history: [],
							tools: [{ name: "lookup_file", description: "Read a file.", parameters: {} }],
						},
						protocol: { version: 2, endpointDigest: "1".repeat(64) },
						results: [
							{
								wire: {
									id: "previous_call",
									name: "read_context",
									arguments: {},
									text: "Existing context.",
									is_error: false,
								},
							},
						],
					},
					call,
					action: {
						tool_use_id: call.id,
						awaits: "confirmation",
						name: call.name,
						mcp_server_name: "",
						input: call.arguments,
					},
				},
			},
		},
	]
	for (const { id, stored } of records) {
		const shape = harnessStorageManifest.find((entry) => entry.id === id)
		if (shape === undefined) {
			throw new Error(`Missing persisted ${id} schema`)
		}
		const codec = Schema.toCodecJson(shape.schema)
		const decoded = Schema.decodeSync(codec, { onExcessProperty: "error" })(stored)
		expect(Schema.encodeUnknownSync(codec)(decoded), id).toEqual(stored)
	}
})

it.effect(
	"round-trips the current Pi document envelopes and rejects invalid metadata and values",
	() =>
		Effect.gen(function* () {
			for (const spec of CHECKFU_PI_DOCS) {
				const def = spec.token.definition
				const shape: HarnessStorageShape = {
					id: piDocShapeId(def.kind),
					kind: "pi-doc",
					schema: piDocPersistedSchema(spec),
				}
				for (const stored of yield* storedSamples(shape, 3)) {
					const value = yield* Schema.decodeUnknownEffect(shape.schema)(stored)
					const envelope = yield* Schema.encodeUnknownEffect(shape.schema)(value)
					expect(envelope).toEqual(stored)
					expect(envelope).toMatchObject({
						version: def.version,
						scope: def.scope,
						family: def.family === true,
					})
					if (typeof stored !== "object" || stored === null) {
						throw new Error("Expected a Pi document envelope")
					}
					for (const change of [
						{ scope: "task" },
						{ family: def.family !== true },
						{ version: def.version + 1 },
						{ value: {} },
						{ value: [] },
					]) {
						expect(yield* rejects(shape, { ...stored, ...change })).toBe(true)
					}
				}
			}
			const transformed: HarnessStorageShape = {
				id: piDocShapeId(SettledUsage.definition.kind),
				kind: "pi-doc",
				schema: piDocPersistedSchema({
					token: SettledUsage,
					schema: Schema.Struct({
						count: Schema.FiniteFromString,
						weight: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(42))),
					}),
				}),
			}
			const envelope = { version: 1, scope: "session", family: true }
			expect(yield* rejects(transformed, { ...envelope, value: { count: 1, weight: 42 } })).toBe(
				false,
			)
			for (const value of [
				{ count: "1", weight: 42 },
				{ count: 1 },
				{ count: 1, weight: Number.NaN },
			]) {
				expect(yield* rejects(transformed, { ...envelope, value })).toBe(true)
			}
		}),
)

it.effect(
	"checks conversation history and fork semantics in the current Pi document envelope",
	() =>
		Effect.gen(function* () {
			const definition = { kind: "checkfu.test-note", version: 1, scope: "conversation" as const }
			const schema = Schema.Struct({ note: Schema.String })
			expect(() => piDocPersistedSchema({ token: { definition }, schema })).toThrow(
				"history and fork",
			)
			const shape: HarnessStorageShape = {
				id: piDocShapeId(definition.kind),
				kind: "pi-doc",
				schema: piDocPersistedSchema({
					token: { definition: { ...definition, history: "latest", fork: "current" } },
					schema,
				}),
			}
			const stored = {
				version: 1,
				scope: "conversation",
				history: "latest",
				fork: "current",
				family: false,
				value: { note: "test" },
			}
			expect(yield* rejects(shape, stored)).toBe(false)
			expect(yield* rejects(shape, { ...stored, history: "rewindable" })).toBe(true)
			expect(yield* rejects(shape, { ...stored, fork: "initial" })).toBe(true)
		}),
)

it.each(["pcrd_00000000000000000000000000000001", "provider-key/organization-7"])(
	"tracks retained alternate harness credentials for %s",
	(modelCredentialId) => {
		const binding = { provider: "deepseek", modelId: "deepseek-v4.1-flash", modelCredentialId }
		const turn = {
			...binding,
			harness: "deepseek",
			operationId: "turn:1",
			turn: 1,
			system: null,
			text: "Continue the saved turn.",
			unpublishedOperationIds: [],
		}
		for (const [name, value] of [
			["model-binding", binding],
			["turn-request", turn],
		] as const) {
			const shape = harnessStorageManifest.find(({ id }) => id === `harness-record:${name}`)
			if (shape === undefined) {
				throw new Error(`Missing persisted ${name} schema`)
			}
			const decode = Schema.decodeUnknownSync(shape.schema)
			expect(decode(value)).toEqual(value)
			expect(() => decode({ ...value, modelCredentialId: "" })).toThrow()
		}
	},
)
