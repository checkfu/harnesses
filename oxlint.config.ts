// Copied from checkfu/checkfu oxlint.config.ts (general and Effect rules only). Keep the two in step.
import cloudflare from "@cloudflare/oxlint-config"
import { strict as effectStrict } from "@effect/tsgo/oxlint-presets"
import { defineConfig } from "oxlint"

const LEGACY_DISCOVERY = ["**/LegacyDiscovery", "**/LegacyDiscovery/**"]

export default defineConfig({
	...cloudflare,
	extends: [effectStrict],
	ignorePatterns: [
		...(cloudflare.ignorePatterns ?? []),
		"dist",
		".stryker-tmp",
		"reports",
		"stryker-setup-*.js",
	],
	rules: {
		...cloudflare.rules,
		"effecttsgo/any-unknown-in-error-context": "error",
		"effecttsgo/crypto-random-uuid-in-effect": "error",
		"effecttsgo/effect-try-without-catch": "error",
		"effecttsgo/experimental-api-usage": "off",
		"effecttsgo/global-console-in-effect": "error",
		"effecttsgo/global-date-in-effect": "error",
		"effecttsgo/global-fetch-in-effect": "error",
		"effecttsgo/global-random-in-effect": "error",
		"effecttsgo/global-timers-in-effect": "error",
		"effecttsgo/map-map-error-to-map-both": "error",
		"effecttsgo/nested-effect-gen-yield": "error",
		"effecttsgo/prefer-schema-type-property": "error",
		"effecttsgo/process-env-in-effect": "error",
		"effecttsgo/promise-all-in-effect": "error",
		"effecttsgo/promise-race-in-effect": "error",
		"effecttsgo/provide-merge-all-to-array": "error",
		"effecttsgo/schema-union-of-literals": "error",
		"effecttsgo/service-not-as-class": "error",
		"effecttsgo/unsafe-effect-type-assertion": "error",
		"effecttsgo/unstable-api-usage": "off",
		"@typescript-eslint/ban-ts-comment": [
			"error",
			{
				"ts-expect-error": true,
				"ts-ignore": true,
				"ts-nocheck": true,
				"ts-check": false,
			},
		],
		"no-warning-comments": [
			"error",
			{ terms: ["oxlint-disable", "eslint-disable"], location: "anywhere" },
		],
		"import/no-cycle": "error",
		"import/no-duplicates": "error",
		"no-proto": "error",
		"no-sequences": "error",
		"promise/no-new-statics": "error",
		"promise/valid-params": "error",
		"vitest/no-focused-tests": "error",
		"vitest/no-disabled-tests": "error",
		"no-unused-vars": [
			"error",
			{
				ignoreRestSiblings: true,
				argsIgnorePattern: "^_",
				varsIgnorePattern: "^_",
				caughtErrorsIgnorePattern: "^_",
			},
		],
		"no-restricted-imports": [
			"error",
			{
				patterns: [
					{
						group: LEGACY_DISCOVERY,
						message:
							"Legacy connector discovery is confined to src/LegacyDiscovery/ and its existing saved-turn compatibility seams. Do not add new callers.",
					},
				],
			},
		],
		"import-x/no-namespace": "off",
		"quality/no-conditional-empty-object-spread": "off",
	},
	overrides: [
		...(cloudflare.overrides ?? []),
		{
			files: ["**/*.{test,spec}.{ts,tsx,mts,cts}"],
			rules: {
				"unicorn/consistent-function-scoping": "off",
			},
		},
		{
			files: ["**/test/**/*.{ts,tsx,mts,mjs}"],
			rules: {
				"quality/no-chained-type-assertions": "off",
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			// Workers and the standard library type the same runtime objects separately; this file bridges them.
			files: ["src/Harness/Native/WorkersBoundary.ts"],
			rules: {
				"quality/no-chained-type-assertions": "off",
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			// Pi brands its ids without constructors and reads only the name of a filtered tool.
			files: ["src/Pi/PiBrands.ts"],
			rules: {
				"quality/no-chained-type-assertions": "off",
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			// The empty global interface merges with a consumer's ambient DurableObjectState, if any.
			files: ["src/Protocol/Cloudflare.ts"],
			rules: {
				"typescript/no-empty-object-type": "off",
			},
		},
		{
			// The one module that writes to the console.
			files: ["src/Log.ts", "container/src/Log.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			// The largest source file, src/Pi/PiDurableEngine.ts, rounded up to the next hundred lines.
			files: ["src/**", "container/src/**", "scripts/**"],
			rules: {
				"max-lines": ["error", { max: 1300 }],
			},
		},
		{
			files: ["src/LegacyDiscovery/**"],
			rules: {
				"no-restricted-imports": "off",
			},
		},
		{
			files: [
				"src/Harness/CustomHarness.ts",
				"src/Harness/HarnessTools.ts",
				"src/Harness/ManagedToolHost.ts",
				"src/Harness/SteppedHarness.ts",
				"src/Harness/ToolActions.ts",
				"src/Pi/Codemode.ts",
				"src/Pi/PiDurableEngine.ts",
				"src/Pi/PiMcpSession.ts",
				"src/Pi/Session.ts",
				"test/**",
			],
			rules: {
				"no-restricted-imports": [
					"error",
					{
						patterns: [
							{
								group: [...LEGACY_DISCOVERY, "!**/LegacyDiscovery/index.ts"],
								message:
									"Import legacy connector discovery only through src/LegacyDiscovery/index.ts.",
							},
						],
					},
				],
			},
		},
	],
})
