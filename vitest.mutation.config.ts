import { configDefaults, defineConfig } from "vitest/config"

// Mutation runs skip container tests (node:test), Stryker's backup folder, the example worker test
// (which imports built dist/ rather than src/), and the slow property/bounds suites so each mutant
// finishes quickly instead of spending tens of seconds in fast-check loops.
export default defineConfig({
	test: {
		exclude: [
			...configDefaults.exclude,
			"container/**",
			".stryker-tmp/**",
			"test/CustomHarnessExample.test.mjs",
			"test/PiResultBounds.test.ts",
			"test/PiTranscriptProperty.test.ts",
		],
	},
})
