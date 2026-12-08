import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { harnessStorageManifest } from "../src/Host/StorageManifest.ts"

const lockUrl = new URL("./StorageManifest.lock.json", import.meta.url)
const fingerprint = (schema: Schema.Codec<unknown, unknown, never, never>) =>
	createHash("sha256")
		.update(JSON.stringify(Schema.toJsonSchemaDocument(Schema.toCodecJson(schema))))
		.digest("hex")
const current = Object.fromEntries(
	harnessStorageManifest
		.map((shape) => [shape.id, fingerprint(shape.schema)] as const)
		.toSorted(([left], [right]) => left.localeCompare(right)),
)

it("stored shapes match the committed lock", () => {
	if (process.env["CUT_STORAGE_LOCK"] === "1") {
		writeFileSync(lockUrl, `${JSON.stringify(current, null, "\t")}\n`)
	}
	expect(
		current,
		"A stored shape changed. Data written by released versions must still decode. If the change is intended and old data still decodes, run `bun run storage:cut` and commit the lock.",
	).toEqual(JSON.parse(readFileSync(lockUrl, "utf8")))
})
