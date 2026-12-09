import { readdirSync, readFileSync } from "node:fs"
import { dirname, posix, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const LEGACY_DIR = "src/LegacyDiscovery/"
const LEGACY_FACADE = "src/LegacyDiscovery/index.ts"

const ALLOWED_LEGACY_SEAMS = [
	"src/Harness/CustomHarness.ts",
	"src/Harness/HarnessTools.ts",
	"src/Harness/ManagedToolHost.ts",
	"src/Harness/SteppedHarness.ts",
	"src/Harness/ToolActions.ts",
	"src/Pi/Codemode.ts",
	"src/Pi/PiDurableEngine.ts",
	"src/Pi/PiMcpSession.ts",
	"src/Pi/Session.ts",
]

const walkFiles = (dir: string): Array<string> => {
	const results: Array<string> = []
	for (const entry of readdirSync(resolve(root, dir), { withFileTypes: true })) {
		const path = posix.join(dir, entry.name)
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue
			results.push(...walkFiles(path))
		} else if (/\.(?:ts|mts|js|mjs)$/u.test(entry.name)) {
			results.push(path)
		}
	}
	return results
}

const FROM_SPECIFIER = /\bfrom\s+["']([^"']+)["']/gu
const SIDE_EFFECT_IMPORT = /(?:^|[;\n])\s*import\s+["']([^"']+)["']/gu
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*[,)]/gu

const moduleSpecifiers = (source: string): Array<string> => {
	const specifiers: Array<string> = []
	for (const pattern of [FROM_SPECIFIER, SIDE_EFFECT_IMPORT, DYNAMIC_IMPORT]) {
		for (const match of source.matchAll(pattern)) {
			const specifier = match[1]
			if (specifier !== undefined) specifiers.push(specifier)
		}
	}
	return specifiers
}

const resolveRelative = (fromFile: string, specifier: string): string | undefined => {
	if (!specifier.startsWith(".")) return undefined
	return relative(root, resolve(root, dirname(fromFile), specifier))
		.split("\\")
		.join("/")
}

describe("Legacy connector discovery confinement", () => {
	it("restricts src/ imports of src/LegacyDiscovery/ to the facade from approved compatibility seams", () => {
		const srcFiles = [...walkFiles("src"), ...walkFiles("container/src"), ...walkFiles("scripts")]
		const facadeCallers: Array<string> = []
		const internalImports: Array<string> = []

		for (const file of srcFiles) {
			if (file.startsWith(LEGACY_DIR)) continue
			const source = readFileSync(resolve(root, file), "utf8")
			for (const specifier of moduleSpecifiers(source)) {
				const target = resolveRelative(file, specifier)
				if (target === undefined) continue
				if (target === LEGACY_FACADE) {
					facadeCallers.push(file)
				} else if (target === "src/LegacyDiscovery" || target.startsWith(LEGACY_DIR)) {
					internalImports.push(`${file} -> ${target}`)
				}
			}
		}

		expect(internalImports).toEqual([])
		expect([...new Set(facadeCallers)].toSorted()).toEqual(ALLOWED_LEGACY_SEAMS)
	})

	it("keeps tests importing legacy discovery only through the facade", () => {
		const internalImports: Array<string> = []
		for (const file of walkFiles("test")) {
			const source = readFileSync(resolve(root, file), "utf8")
			for (const specifier of moduleSpecifiers(source)) {
				const target = resolveRelative(file, specifier)
				if (
					target !== undefined &&
					target !== LEGACY_FACADE &&
					(target === "src/LegacyDiscovery" || target.startsWith(LEGACY_DIR))
				) {
					internalImports.push(`${file} -> ${target}`)
				}
			}
		}
		expect(internalImports).toEqual([])
	})

	it("keeps legacy-only tool names out of active source modules", () => {
		const offenders: Array<string> = []
		for (const file of [...walkFiles("src"), ...walkFiles("container/src")]) {
			if (file.startsWith(LEGACY_DIR)) continue
			const source = readFileSync(resolve(root, file), "utf8")
			if (/["'`]mcp__describe_tool["'`]/u.test(source)) {
				offenders.push(file)
			}
		}
		expect(offenders).toEqual([])
	})

	it("does not expose LegacyDiscovery in package exports or files", () => {
		const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
			readonly exports?: Record<string, unknown>
			readonly files?: ReadonlyArray<string>
		}
		expect(JSON.stringify(pkg.exports ?? {})).not.toContain("LegacyDiscovery")
		expect(JSON.stringify(pkg.files ?? [])).not.toContain("LegacyDiscovery")
	})

	it("keeps the oxlint allowlist synchronized with the approved compatibility seams", () => {
		const oxlint = JSON.parse(readFileSync(resolve(root, ".oxlintrc.json"), "utf8")) as {
			readonly overrides?: ReadonlyArray<{ readonly files?: ReadonlyArray<string> }>
		}
		const seamOverride = oxlint.overrides?.find((entry) =>
			entry.files?.includes("src/Pi/PiMcpSession.ts"),
		)
		expect(seamOverride?.files?.filter((file) => file.startsWith("src/")).toSorted()).toEqual(
			ALLOWED_LEGACY_SEAMS,
		)
	})
})
