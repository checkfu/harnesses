import type { Plugin } from "rolldown"

const packageImporter = import.meta.filename

// OpenCode's SDK and plugin exchange Effect values. Bundle the same Effect
// instance used by the harness so a consumer's install layout cannot split them.
const harnessEffect: Plugin = {
	name: "cloudflare-harness-effect",
	resolveId: {
		order: "pre",
		handler(source) {
			if (source === "effect" || source.startsWith("effect/")) {
				return this.resolve(source, packageImporter, { skipSelf: true })
			}
		},
	},
}

export const harnessWorkerdPlugins: ReadonlyArray<Plugin> = [harnessEffect]
