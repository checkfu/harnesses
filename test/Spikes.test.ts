import { describe, expect, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

describe("Phase 1 spikes (S4 DeepSeek, S5 OpenCode)", () => {
	it("Spike S5: @opencode/sdk exposes workerd and workerd/effect profiles with workspaceProviders", () => {
		const sdkRoot = join(root, "node_modules/@opencode/sdk")
		const pkg = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8")) as {
			readonly exports?: Readonly<Record<string, unknown>>
		}
		expect(pkg.exports).toHaveProperty("./workerd")
		expect(pkg.exports).toHaveProperty("./workerd/effect")
		const dts = readFileSync(join(sdkRoot, "dist/effect/workerd.d.ts"), "utf8")
		expect(dts).toContain("workspaceProviders")
		expect(dts).toContain("export declare const create")
		expect(dts).toContain("export declare const layer")
	})

	it("Spike S4: @checkfu/deepseek-durable-objects exposes engine, harness, and transport entry points", () => {
		const dsRoot = join(root, "node_modules/@checkfu/deepseek-durable-objects")
		const pkg = JSON.parse(readFileSync(join(dsRoot, "package.json"), "utf8")) as {
			readonly exports?: Readonly<Record<string, unknown>>
		}
		expect(pkg.exports).toHaveProperty(".")
		expect(pkg.exports).toHaveProperty("./harness")
		expect(pkg.exports).toHaveProperty("./transport")
		const dts = readFileSync(join(dsRoot, "dist/DeepSeek.d.ts"), "utf8")
		expect(dts).toContain("openDeepSeekSession")
	})
})
