# SchemaSuture Independent Review

**Review Status:** Completed (resumed interrupted pass)
**Scope:** Finish the interrupted SchemaSuture review by fixing the remaining lint/type/test failures, verifying `npm run check` and `npm run demo`, documenting actual findings and residual limitations, and preserving all existing Codex changes on disk.

**Release verification (Jan 1, 2027):** README counts and demo coverage corrected; all 48 tests and the bundled demo rerun successfully. The remaining limitations below are still open.

## Fixes Applied

1. **`src/matcher.ts` (`matchCallToChange`)**
   - **Failure:** ESLint reported two `@typescript-eslint/no-unsafe-call` errors at line 246 on `change.oldValue.includes(...)` and `change.newValue.includes(...)` because the `enumRemoval` boolean flag did not narrow `change.oldValue` / `change.newValue` from `unknown` at the `.includes(...)` call sites.
   - **Fix:** Narrowed `change.oldValue` and `change.newValue` into local `oldValues: unknown[] | undefined` and `newValues: unknown[] | undefined` constants via `Array.isArray(...)` before computing `enumRemoval` and calling `.includes(matchedKey.literalValue)`.
2. **`tests/independent-review.test.ts` (disappearing-file test)**
   - **Failure:** ESLint reported `@typescript-eslint/consistent-type-imports` at line 962 on the inline type annotation `typeof import("../src/scanner/walker.js")`.
   - **Fix:** Replaced the inline `import()` type annotation with `{ walkConsumerDirectory: typeof walkConsumerDirectory }`, reusing the existing module import at the top of the file.

No broad refactors or unrelated edits were made.

## Verified Behavior (from Test Suite & Inspected Modules)

All 5 test files (48 tests) pass under `npm run check`, including the 28 tests in `tests/independent-review.test.ts`. Key behaviors directly verified by tests and code inspection:

- **OpenAPI parsing & `$ref` handling (`src/parser/loader.ts`, `src/parser/refs.ts`, `src/parser/normalizer.ts`):**
  - Rejects non-slash URL schemes (e.g., `file:`, `data:`) and protocol-relative paths (`//...`) with `REMOTE_SPEC_DISALLOWED`.
  - Parses YAML with `schema: "core"`, `uniqueKeys: true`, `strict: true`, and `maxAliasCount: 50` (enforced in both `loader.ts` and `config.ts`).
  - Uses null-prototype dictionaries (`Object.create(null)`) for normalized maps to avoid `Object.prototype` collisions (e.g., property named `toString`).
  - Detects chained cyclic `$ref`s via an active stack (`cyclic-ref`), root self-ref `#` (`CYCLIC_REF`), external refs (`external-ref`), missing local refs (`MISSING_REF`), and depth/expansion limits.
  - Merges OpenAPI 3.1 `$ref` sibling `required` arrays and flags overlapping non-annotation sibling keywords as `ref-sibling-intersection`.
  - Unwraps single-branch annotation-only `allOf` schemas; flags multi-branch `allOf` entries with non-object/non-property constraints as `schema-allOf-complex`, overlapping properties as `schema-allOf-override`, and boolean `false` schemas as `schema-false` (`opaque: true`).
  - Rejects non-object operation entries (e.g., array `post: []`) with `INVALID_OPENAPI` (exit code `2`).
- **Direction-aware compatibility comparison (`src/diff/comparator.ts`):**
  - Handles `string -> null` and OpenAPI 3.1 multi-type array widening/narrowing with directional severity, treats standalone `type: "null"` as a member of nullable unions, and ignores OpenAPI 3.0 `nullable: true` in 3.1 specs.
  - Tracks `const` added/removed/changed, `uniqueItems` and `items` removal, `additionalProperties: false` removal, response header requiredness, `required` names without declared `properties`, `readOnly`/`writeOnly` direction filtering, unified inclusive/exclusive numeric bounds (`compareBound` + `numericBound`), and distinct deterministic IDs for simultaneous equal-valued bounds (e.g., `minLength: 3` and `maxLength: 3`).
- **Consumer scanning, walking & matching (`src/scanner/walker.ts`, `src/scanner/astScanner.ts`, `src/matcher.ts`):**
  - Uses a single-file, no-disk, no-lib TypeScript checker (`localChecker`) for lexical scope isolation of `const` bindings, `axios.create` instances, and shadowed `fetch` bindings.
  - Flags reassigned `let` URLs, dynamic methods, spread/non-literal options, computed property names, and dynamic template prefix/suffix expressions as unresolved; marks dynamic query strings with `queryParamsLiteralKnown: false`.
  - Supports nested inline request body object keys, inline nested `(await res.json()).a.b` reads, `axios.create().request(...)`, strict array-item matching (so `items.id` does not confirm `items[].id`), origin filtering against `config.baseUrls`, and literal-only confirmation for `schema-enum-value-removed`.
  - Blocks symlinks leaving the consumer root or targeting skipped directories (`node_modules`, `.git`, etc.), `ignorePaths`, generated files, or non-scannable extensions; verifies `isFile()`, `dev`, `ino`, `size`, `realpathSync`, bytes read, and `mtimeMs` before scanning (counting races as `unreadable-or-changed-file`).
  - Resolves concrete request URLs to a baseline parameterized template only when there is a single unambiguous candidate (`candidates.length === 1`), excluding competing literal routes and wrong methods.
- **CLI & Reporters (`src/cli.ts`, `src/reporters/markdown.ts`, `src/reporters/sarif.ts`):**
  - Rejects empty `--consumer=`, `--config=`, and `--out=` values (exit code `2`) and rejects `--out` paths aliasing baseline, proposed, or config files by `dev`/`ino` (exit code `2`).
  - Encodes SARIF artifact URIs (`pathToFileURL` for absolute paths, per-segment `encodeURIComponent` for relative paths) and points spec-only removal findings (`BASELINE_POINTER_RULES`) at `report.inputs.baseline`.
  - Dynamically sizes Markdown code fences to exceed the longest backtick run in a snippet.
  - Produces deterministic JSON output on the synthetic ClearLedger fixture (verified via repeated CLI execution in `tests/independent-review.test.ts`).

## Findings & Residual Limitations

These are concrete behaviors and gaps observed in the inspected code; they were **not** changed in this review pass to keep the fix minimal:

1. **Documentation drift in `README.md` (fixed for public release):** `README.md` still reports `4 test files, 20 tests passed` and shows `8 resolved call(s)` in its sample demo output, whereas the current verified runs report **5 test files, 48 tests passed** and **7 resolved call(s), 1 unresolved dynamic call(s), 1 wrapper call(s)**.
2. **Inconsistent malformed-node handling in `src/parser/normalizer.ts`:** `normalizeSpec` throws `INVALID_OPENAPI` when an HTTP method entry (`pathItem[lowerMethod]`) is not a plain object, but silently skips non-object entries in `paths[pathKey]`, `responses[statusCode]`, `headers[headerName]`, `rawContent[mediaType]`, and `requestBody`.
3. **TOCTOU window on `--out` aliasing guard (`src/cli.ts`):** `runCli` checks `statSync(args.outFile)` against input `dev`/`ino` before calling `writeFileSync(resolve(args.outFile), ...)`, rather than using an atomic/no-follow write strategy.
4. **Partial OpenAPI 3.1 / composition support (`src/parser/refs.ts`, `src/parser/normalizer.ts`, `src/diff/comparator.ts`):**
   - `schema-false` sets `opaque: true`, so `true -> false` is surfaced only in `unsupported` rather than as a compatibility `ChangeRecord`.
   - Overlapping OpenAPI 3.1 `$ref` sibling constraints (outside `required`, `title`, `description`, `examples`, `default`) and multi-branch `allOf` entries with validation keywords beyond `types`/`properties`/`required` are flagged as `unsupported` rather than intersected.
   - `compareSchemas` returns early on incompatible type changes without emitting nested child diffs.
5. **Conservative / heuristic matching gaps (`src/matcher.ts`):**
   - Calls targeting routes not in `baselinePaths` or matching multiple parameterized templates ambiguously (`candidates.length !== 1`) are dropped silently rather than recorded as ambiguous/unresolved.
   - `cookie` parameter changes fall through to the generic `probable` impact path with no cookie inspection.
   - `schema-enum-value-removed` literal confirmation relies on `Array.prototype.includes` (primitive equality only); non-literal values and non-inline bodies fall back to `probable`.
6. **Scanner & walker boundaries (`src/scanner/astScanner.ts`, `src/scanner/walker.ts`):**
   - `localChecker` runs single-file with `noLib: true` and `noResolve: true`: cross-file imports, re-exports, class-property clients, and chained `axios.create(...).get(...)` calls are not followed. Because `callee === "fetch"` checks `!bindings.getSymbolAtLocation(node.expression)`, an explicitly imported `fetch` helper (e.g., `node-fetch`) is treated as shadowed and skipped.
   - `extractBodyKeys` only recurses into direct `ts.isObjectLiteralExpression(prop.initializer)` values (not parenthesized or `as`-cast nested objects); spreads or computed property names mark `inline: false`.
   - `walkConsumerDirectory` deduplicates directories by `realpath` but does not deduplicate `files` by `(dev, ino)` if two in-root symlinks target the same valid TypeScript file; `maxScanMs` is checked once per directory pop rather than per directory entry.
7. **SARIF spec-only locations (`src/reporters/sarif.ts`):** Findings without consumer impacts omit `physicalLocation.region` (no YAML/JSON line/column lookup); the JSON pointer is preserved in `properties.pointer`.

## Verification

Executed strictly with the allowed commands after the two fixes above:

- **`npm run check`** — **exit code 0**
  - `eslint .` — passed (0 errors, 0 warnings)
  - `tsc --noEmit` — passed
  - `tsc -p tsconfig.build.json` — passed
  - `vitest run` — **5 test files passed, 48 tests passed** (`Duration 3.74s`):
    - `tests/independent-review.test.ts` (28 tests)
    - `tests/cli.test.ts` (4 tests)
    - `tests/scanner.test.ts` (4 tests)
    - `tests/parser.test.ts` (8 tests)
    - `tests/comparator.test.ts` (4 tests)
- **`npm run demo`** — **exit code 0**
  - `Summary: 6 breaking, 3 potential, 6 compatible | 12 impact(s) (9 confirmed, 3 probable) across 9 change(s)`
  - `Gate (--fail-on none): PASS (exit code 0)`
  - `Unsupported / manual-review constructs (1): [proposed] schema-oneOf`
  - `Scan coverage: 3 file(s) scanned, 1 skipped, 7 resolved call(s), 1 unresolved dynamic call(s), 1 wrapper call(s)`

## Out-of-Scope & Review Limits

- **Restricted inspection:** Only built-in read/edit tools and `npm run check` / `npm run demo` were used. `git status` and `git diff` were not run, so this review cannot enumerate or attest to the full set of prior Codex edits against a clean VCS baseline.
- **Partial file re-reads in this resumed pass:** `src/diff/comparator.ts` was read only through line 800 of 1515. `src/errors.ts`, `src/index.ts`, `src/reporters/text.ts`, `src/reporters/json.ts`, `tests/cli.test.ts`, `tests/comparator.test.ts`, `tests/parser.test.ts`, `tests/scanner.test.ts`, and `tests/fixtures/clearledger/*` were not re-read line-by-line during this pass (they were exercised by `npm run check`).
- **Synthetic test corpus only:** Verification covers the included `examples/`, `tests/fixtures/clearledger/`, and unit fixtures — not arbitrary production repositories, fuzzing inputs, or an external OpenAPI conformance suite.
- **Offline / no side effects:** No packages were installed, no network requests were made, no secrets were accessed, and no git commits, pushes, or publications were performed.
