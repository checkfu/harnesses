import cloudflare from "@alchemy.run/cloudflare-runtime/rolldown"
import { harnessWorkerdPlugins } from "@checkfu/harnesses/workerd"
import { readFile } from "node:fs/promises"
import { rolldown } from "rolldown"

const config = JSON.parse(await readFile("wrangler.opencode.json", "utf8"))
const bundle = await rolldown({
	input: "src/opencode.mjs",
	platform: "neutral",
	plugins: [
		...harnessWorkerdPlugins,
		cloudflare({
			compatibilityDate: config.compatibility_date,
			compatibilityFlags: config.compatibility_flags,
		}),
	],
})
try {
	await bundle.write({
		dir: "build",
		entryFileNames: "opencode.mjs",
		chunkFileNames: "chunks/[name]-[hash].mjs",
		format: "esm",
		minify: true,
	})
} finally {
	await bundle.close()
}
