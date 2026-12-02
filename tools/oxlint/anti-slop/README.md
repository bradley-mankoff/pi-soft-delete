# Vendored anti-slop rules

These six Oxlint rules come from anti-slop, an MIT-licensed rule set by Dillon Mulroy.

- Upstream repository: https://github.com/dmmulroy/anti-slop
- Upstream commit: `63dbb09` (commit message: "docs: recommend cloudflare/oxlint-config over anti-slop")
- License: `LICENSE` in this folder, copied verbatim from the upstream root. `vendor/eslint-stylistic/LICENSE` is the separate license for the vendored ESLint Stylistic code.

## Rules vendored here

- `no-module-mocking` (`rules/no-module-mocking.ts`)
- `no-runtime-typeof` (`rules/no-runtime-typeof.ts`)
- `no-shape-in-symbol-names` (`rules/no-shape-in-symbol-names.ts`)
- `no-unknown-parameters` (`rules/no-unknown-parameters.ts`)
- `require-readable-spacing` (`rules/require-readable-spacing.ts`)
- `require-safety-comment-for-type-assertion` (`rules/require-safety-comment-for-type-assertion.ts`)

The other twelve anti-slop rules are not vendored. `@cloudflare/oxlint-config` 0.2.0 already enables them through the `quality/` plugin of `@nkzw/oxlint-config`.

## Layout

The folder mirrors upstream's `src/` so that the relative imports in each file still resolve without edits:

- `index.ts` registers only the six rules above. Upstream's `src/index.ts` registers all eighteen generic rules.
- `rules/` holds the six rule files copied from upstream `src/rules/`. The rule test files are not copied.
- `shared/` holds `scope.ts` and `function-parameters.ts`, the two helpers those rules import.
- `vendor/eslint-stylistic/` holds the padding-line code that `require-readable-spacing` uses, copied from upstream `src/vendor/eslint-stylistic/`. Its `UPSTREAM.md` names the ESLint Stylistic commit.

## Updating

Upstream's README says to vendor anti-slop, not to depend on it as an npm package. To update, fetch a newer upstream commit, compare each file above against it, copy in the changes, and update the commit hash in this README. `@oxlint/plugins` in `package.json` must stay at the same exact version as `oxlint`, because the plugin imports from it.

`oxlint.config.ts` lists this folder in `ignorePatterns`, so `npm run lint` does not lint these files. Upstream's own lint rules and test suite are not run here. `vendor/eslint-stylistic/UPSTREAM.md` differs from upstream only in its last two paragraphs, which describe this repo's checks in place of upstream's.
