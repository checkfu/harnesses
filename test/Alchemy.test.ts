import * as NodeServices from "@effect/platform-node/NodeServices"
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts"
import * as Effect from "effect/Effect"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SourceContext, WorkerProps } from "@alchemy.run/cloudflare/Workers"
import { expect, it } from "vitest"
import { harnessWorkerSource } from "../src/Alchemy.ts"

it("preserves the host's Alchemy build options while adding harness plugins", async () => {
	const directory = await mkdtemp(join(tmpdir(), "checkfu-harness-build-"))
	try {
		const entry = join(directory, "worker.mjs")
		const bundleFile = join(directory, "dist", "host-worker.mjs")
		await writeFile(join(directory, "package.json"), '{"type":"module"}')
		await writeFile(
			entry,
			'\nimport value from "virtual:host-value";\n' +
				"export default { fetch() { return new Response(value); } };\n",
		)
		const context = {
			id: "worker",
			fqn: "worker",
			workerName: "checkfu-test-worker",
			compatibility: { date: "2026-11-17", flags: ["nodejs_compat"] },
			entry: { kind: "external" },
			stack: { name: "checkfu-test", stage: "test" },
			dotAlchemy: join(directory, ".alchemy"),
			env: undefined,
			selfUrl: undefined,
			assets: undefined,
			extraOptions: {
				pure: false,
				input: {
					plugins: {
						name: "host-value",
						resolveId: (id: string) => (id === "virtual:host-value" ? "\0host-value" : null),
						load: (id: string) =>
							id === "\0host-value" ? 'export default "Host supplied value";' : null,
					},
				},
				output: { file: bundleFile },
			},
		} satisfies Omit<SourceContext, "extraOptions"> & {
			readonly extraOptions: NonNullable<WorkerProps["build"]>
		}
		const { code, hash, sourceHash } = await Effect.runPromise(
			Effect.gen(function* () {
				const source = yield* harnessWorkerSource(entry).make({}, { rootDir: directory })
				const output = yield* source.build(context)
				const sourceHash = yield* source.hash(context, undefined)
				return { code: output.bundle?.files[0].content, hash: output.bundle?.hash, sourceHash }
			}).pipe(
				Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), context.fqn)),
				Effect.scoped,
				Effect.provide(NodeServices.layer),
			),
		)
		expect(typeof code).toBe("string")
		expect(await readFile(bundleFile, "utf8")).toBe(code)
		expect(code).toContain("Host supplied value")
		expect(code).not.toContain("virtual:host-value")
		expect(sourceHash.bundle).toBe(hash)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
