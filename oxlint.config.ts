import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: [
		...cloudflare.ignorePatterns,
		// Vendored anti-slop rules, which are upstream code; see tools/oxlint/anti-slop/README.md.
		"tools/oxlint/anti-slop/**",
		// Agent and editor tooling folders hold their own config, not code this repo owns.
		".beads/**",
		".archon/**",
		".gitnexus/**",
		".agents/**",
		".pi/**",
		".claude/**",
	],
	jsPlugins: [{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" }],
	rules: {
		"anti-slop/no-module-mocking": "error",
		"anti-slop/no-runtime-typeof": "error",
		"anti-slop/no-shape-in-symbol-names": "error",
		"anti-slop/no-unknown-parameters": "error",
		"anti-slop/require-readable-spacing": "error",
		"anti-slop/require-safety-comment-for-type-assertion": "error",
	},
	overrides: [
		{
			files: ["tests/**/*.ts"],
			rules: {
				// node:test awaits each top-level test(...) promise itself, so a void prefix on each one adds nothing.
				"typescript/no-floating-promises": "off",
			},
		},
	],
});
