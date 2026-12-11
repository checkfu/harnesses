import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"

const spec = process.argv[2]
if (spec === undefined) {
	throw new Error("Usage: bun run check:consumer <tarball or npm package spec>")
}
const consumer = mkdtempSync(resolve(tmpdir(), "checkfu-harness-consumer-"))
try {
	cpSync(resolve(import.meta.dirname, "../test/standalone"), consumer, { recursive: true })
	execFileSync(
		"npm",
		[
			"install",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--min-release-age=1",
			"--min-release-age-exclude=@checkfu/*",
			spec.endsWith(".tgz") ? resolve(spec) : spec,
		],
		{ cwd: consumer, stdio: "inherit" },
	)
	const tsc = resolve(import.meta.dirname, "../node_modules/typescript/bin/tsc")
	for (const project of ["tsconfig.json", "tsconfig.imported-state.json"]) {
		execFileSync(process.execPath, [tsc, "--project", project], { cwd: consumer, stdio: "inherit" })
	}
	execFileSync(process.execPath, ["verify.mjs"], { cwd: consumer, stdio: "inherit" })
} finally {
	rmSync(consumer, { force: true, recursive: true })
}
