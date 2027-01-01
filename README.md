# SchemaSuture

**API Compatibility & Consumer Impact Analyzer** — a local-first TypeScript CLI that answers:

> *"What breaks if we ship this OpenAPI change?"*

Unlike a generic schema diff, SchemaSuture compares two local OpenAPI 3.0/3.1 documents with direction-aware request/response semantics **and** scans a local TypeScript consumer codebase using the TypeScript Compiler API to map breaking contract changes directly to likely affected lines, with snippets and explicit confidence ratings (`confirmed`, `probable`, `unresolved`).

- **Local-first & offline:** Never fetches remote `$ref`s, follows external URLs, runs consumer code, calls AI services, or requires API keys.
- **Deterministic:** Canonical change IDs (`SS-<HASH>`), sorted output keys, no wall-clock timestamps.
- **Honest about limits:** Unsupported OpenAPI constructs (`oneOf`, `anyOf`, `not`, webhooks, callbacks, non-JSON media types, cyclic/external `$ref`s) and dynamic URLs are reported explicitly instead of silently treated as safe.
- **Tiny runtime footprint:** Only two runtime dependencies (`typescript` and `yaml`).

[CI](https://github.com/Dewolf1/SchemaSuture/actions/workflows/ci.yml) · [Contributing](CONTRIBUTING.md) · [Issues](https://github.com/Dewolf1/SchemaSuture/issues) · [Independent review](docs/INDEPENDENT_REVIEW.md)

## Quickstart

Requires **Node.js >= 20** and npm. Clone the repository (no npm publication required).

```bash
git clone https://github.com/Dewolf1/SchemaSuture.git
cd SchemaSuture
npm ci
npm run build
npm run demo
```

### CLI Usage

```bash
node dist/cli.js diff <old> <new> [options]
```

| Option | Description |
| --- | --- |
| `--consumer <dir>` | Local TypeScript consumer directory to scan (never leaves root) |
| `--config <file>` | Optional YAML/JSON config (`wrapperPatterns`, `ignorePaths`, `baseUrls`, safety limits) |
| `--format <fmt>` | Output format: `text` \| `json` \| `markdown` \| `sarif` (default: `text`) |
| `--fail-on <threshold>` | Exit `1` threshold: `breaking` \| `potential` \| `none` (default: `breaking`) |
| `--out <file>` | Write output to a file instead of stdout |
| `--include-compatible` | Include compatible changes in `text` and `markdown` output |
| `-h, --help` | Print help text |
| `-v, --version` | Print version |

For a real local comparison after building:

```bash
node dist/cli.js diff ./old.yaml ./new.yaml --consumer ./client --format markdown --fail-on breaking
```

Use `--fail-on none` to inspect findings without failing CI. The demo uses this setting intentionally; a passing gate is not proof of compatibility. Review unsupported constructs and unresolved calls manually. Reports can contain local source snippets, so inspect before sharing.

### Exit Codes

| Code | Meaning |
| ---: | --- |
| `0` | Clear (no breach of `--fail-on` threshold) |
| `1` | Compatibility threshold breached |
| `2` | Invalid input, malformed spec, missing file/ref, or runtime error |

## Example Output (`npm run demo`)

Running against the included Meridian Commerce API fixture (`examples/openapi-v1.yaml` → `examples/openapi-v2.yaml`) and consumer (`examples/consumer`):

```text
SchemaSuture v0.1.0 — API Compatibility & Consumer Impact Report
Baseline: examples/openapi-v1.yaml (OpenAPI 3.0.3)
Proposed: examples/openapi-v2.yaml (OpenAPI 3.0.3)
Consumer: examples/consumer

Summary: 6 breaking, 3 potential, 6 compatible | 12 impact(s) (9 confirmed, 3 probable) across 9 change(s)
Gate (--fail-on none): PASS (exit code 0)

Changes:
  [BREAKING] SS-0F6A3A6797 GET /v1/orders (request)
    Parameter "tenantId" moved from query to header
    Reason: Callers sending "tenantId" in query will break because the endpoint now expects it in header.
    Pointer: /paths/~1v1~1orders/get/parameters/0 [rule: parameter-location-changed]
    Impacts (1):
      - [CONFIRMED] src/orders.ts:8:21 (axios)
        const res = await http.get("/v1/orders", {
        Why: Matched call still sends parameter "tenantId" in query (moved to header).

  [BREAKING] SS-4DFC0DA693 POST /v1/orders (request)
    Required property "currency" added to requestBody[application/json]
    ...
    Impacts (1):
      - [CONFIRMED] src/checkout.ts:14:21 (fetch)
        const res = await fetch(`${API_BASE}/v1/orders`, {
        Why: Inline request body omits required field "currency".

  [BREAKING] SS-2899A24C99 POST /v1/orders (request)
    Enum value(s) removed from field "priority": "low"
    ...
    Impacts (1):
      - [CONFIRMED] src/checkout.ts:20:7 (fetch)
        priority: "low",
        Why: Inline request payload sets field "priority" on POST /v1/orders.

  [BREAKING] SS-FB5BA137D1 DELETE /v1/orders/{orderId} (operation)
    Operation DELETE /v1/orders/{orderId} removed
    ...
    Impacts (1):
      - [CONFIRMED] src/checkout.ts:28:21 (fetch)
        const res = await fetch(`${API_BASE}/v1/orders/${orderId}`, {
        Why: Direct fetch call matches removed operation DELETE /v1/orders/{orderId}.

  [BREAKING] SS-6096B36DE0 GET /v1/users/{userId} (response)
    field "email" became nullable
    ...
    Impacts (2):
      - [CONFIRMED] src/checkout.ts:10:31 (fetch)
        return `${user.fullName} <${user.email.toLowerCase()}>`;
        Why: Reads response field "email" from matched fetch call to GET /v1/users/{userId}.
      - [PROBABLE] src/wrapperClient.ts:14:25 (wrapper)
        const profile = await apiClient.request({
        Why: Calls GET /v1/users/{userId}, though no direct local read of "email" was found in this scope.

  [BREAKING] SS-90EAED1821 GET /v1/users/{userId} (response)
    Property "fullName" removed from response[200][application/json]
    ...
    Impacts (2):
      - [CONFIRMED] src/checkout.ts:10:13 (fetch)
        return `${user.fullName} <${user.email.toLowerCase()}>`;
        Why: Reads response field "fullName" from matched fetch call to GET /v1/users/{userId}.
      - [CONFIRMED] src/wrapperClient.ts:18:17 (wrapper)
        return String(profile.fullName);
        Why: Reads response field "fullName" from matched wrapper call to GET /v1/users/{userId}.

Unsupported / manual-review constructs (1):
  - [proposed] schema-oneOf at /paths/~1v1~1orders/post/requestBody/content/application~1json/schema/properties/paymentMethod/oneOf: Schema construct "oneOf" is not fully analyzed by SchemaSuture and requires manual review.

Scan coverage: 3 file(s) scanned, 1 skipped, 7 resolved call(s), 1 unresolved dynamic call(s), 1 wrapper call(s)
  Unresolved dynamic calls:
    - src/wrapperClient.ts:23:10 (fetch GET): URL is computed dynamically from an expression or external variable.
```

Other output formats:

```bash
npm run demo:json   # Machine-readable deterministic JSON for CI
npm run demo:md     # PR-ready Markdown report with evidence snippets
npm run demo:sarif  # SARIF 2.1.0 for code scanning integrations
```

## Architecture

Each pipeline stage is an independent module under `src/`:

```mermaid
flowchart LR
  A["OpenAPI v1 & v2<br/>(JSON / Safe YAML)"] --> B["loader & LocalRefResolver<br/>(cycle-safe, bounded)"]
  B --> C["normalizer<br/>(3.0 / 3.1 IR + unsupported)"]
  C --> D["comparator<br/>(direction-aware rules)"]
  E["Consumer TS Dir<br/>(bounded walker)"] --> F["astScanner<br/>(TypeScript Compiler API)"]
  CFG["Config YAML/JSON<br/>(wrappers, limits)"] --> B
  CFG --> F
  D --> G["matcher<br/>(method + normalized path + fields)"]
  F --> G
  G --> H["reporters<br/>(text / json / markdown / sarif)"]
  H --> I["cli<br/>(exit codes 0 / 1 / 2)"]
```

## Supported Rule Matrix

| Change | Request Direction | Response Direction | Notes |
| --- | --- | --- | --- |
| Operation removed | — | — | `breaking` (hints if similar path/method/operationId added) |
| Operation added | — | — | `compatible` |
| Parameter location changed (`query` ↔ `header`, etc.) | `breaking` | — | Matched against the **old** location |
| Parameter added (required / optional) | `breaking` / `compatible` | — | |
| Parameter became required / optional | `breaking` / `compatible` | — | |
| Parameter removed (required / optional) | `breaking` / `potential` | — | |
| Request body added/became required | `breaking` | — | |
| Request/response media type removed | `breaking` | `breaking` | Non-JSON schemas flagged as unsupported |
| Response status removed / added | — | `breaking` / `potential` | Added 2xx/4xx/5xx marked `potential` |
| Property added (required / optional) | `breaking` / `compatible` | `compatible` / `compatible` | |
| Property removed | `potential` | `breaking` | Strict servers may reject unknown request keys |
| Property became required / optional | `breaking` / `compatible` | `compatible` / `breaking` | |
| Type changed (incompatible) | `breaking` | `breaking` | |
| Numeric widened (`integer` → `number`) | `compatible` | `potential` | Opposite directionality |
| Numeric narrowed (`number` → `integer`) | `breaking` | `compatible` | Opposite directionality |
| Nullable `false` → `true` (3.0 & 3.1) | `compatible` | `breaking` | Covers `nullable: true` & `type: [T, "null"]` |
| Nullable `true` → `false` (3.0 & 3.1) | `breaking` | `compatible` | |
| Enum value removed / added | `breaking` / `compatible` | `compatible` / `potential` | Added response enum may break exhaustive switches |
| Constraint tightened (`min*`/`max*`) | `breaking` | `compatible` | Covers length, items, min/max, exclusive* |
| Constraint relaxed (`min*`/`max*`) | `compatible` | `potential` | |
| `pattern` / `format` / `multipleOf` changed | `potential` | `potential` | Ambiguous static equivalence |
| `additionalProperties` closed / opened | `breaking` / `compatible` | `compatible` / `potential` | Object-valued schemas flagged as unsupported |

## Configuration

Example (`examples/schema-suture.config.yaml`):

```yaml
baseUrls:
  - https://api.meridian.example.com
wrapperPatterns:
  - callee: apiClient.request
    optionsArgIndex: 0
    baseUrl: https://api.meridian.example.com
ignorePaths:
  - src/fixtures
maxFiles: 500
maxFileSizeBytes: 524288
maxScanMs: 10000
```

Supported wrapper options: `callee`, `method`, `methodArgIndex`, `urlArgIndex`, `bodyArgIndex`, `optionsArgIndex`, `baseUrl`.

## Safety & Bounds

- Local JSON pointers (`#/...`) only; remote/external `$ref`s (`http://`, `https://`, file paths) are never fetched and are recorded in `unsupported`.
- Cyclic `$ref`s are detected via an active resolution stack, bounded, and flagged as `unsupported`; self-root `#` and missing local refs exit with code `2`.
- YAML parsed with `yaml` `schema: "core"`, `uniqueKeys: true`, `strict: true`, and `maxAliasCount: 50` (no unsafe JS/custom tags).
- Consumer directory walker uses `lstat`/`realpath` and never follows symlinks outside `--consumer`; skips `node_modules`, `.git`, `dist`, `build`, `coverage`, `.next`, `out`, `*.d.ts`, `*.generated.*`, `*.gen.*`, `*.pb.ts`, and `*.min.ts`.
- Scan bounds: `maxFiles`, `maxFileSizeBytes`, `maxScanMs`, `maxRefDepth`, `maxRefExpansions`.

## Verification & Test Evidence

Verified locally via `npm run check`:

- `eslint .` — passed (0 errors, 0 warnings)
- `tsc --noEmit` — passed (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`)
- `tsc -p tsconfig.build.json` — passed
- `vitest run` — **5 test files, 48 tests passed**:
  - `tests/parser.test.ts` (8 tests): OpenAPI 3.0/3.1 YAML/JSON loading, `$ref`s, `allOf` merges, cyclic/external/missing/self-root `$ref`s, duplicate YAML keys, unsupported constructs.
  - `tests/comparator.test.ts` (4 tests): request/response directionality, nullability, enums, numeric widening/narrowing, parameter moves, constraints, regex `pattern` ambiguity, renamed path hints, deterministic IDs.
  - `tests/scanner.test.ts` (4 tests): `fetch`/`axios`/wrapper matching, destructuring renames, false-positive prevention, symlink-escape rejection, `maxFiles` truncation, labeled precision/recall check.
  - `tests/cli.test.ts` (4 tests): byte-identical JSON determinism, exact demo assertions, SARIF 2.1.0 structure validation, Markdown/text/`--out`, exit codes `0`/`1`/`2`.

  - `tests/independent-review.test.ts` (28 tests): adversarial parser, scope isolation, matcher certainty, output aliasing, symlink/race handling, SARIF/Markdown escaping, and realistic synthetic ClearLedger fixture.

Reverified on January 1, 2027; see the [independent review](docs/INDEPENDENT_REVIEW.md) for tested boundaries and remaining gaps.

### Labeled Scanner Fixture Result

On the tiny labeled fixture in `tests/scanner.test.ts` (3 positive `DELETE /v1/orders/{orderId}` calls using `fetch`, `axios.delete`, and a configured wrapper; 2 negative calls using `GET` on the same path and `DELETE` on `/v1/invoices/{id}`; 1 dynamic unresolved URL call):

- **TP:** 3, **FP:** 0, **FN (among statically resolvable calls):** 0 → **Precision = 1.00, Recall = 1.00**
- **Unresolved dynamic call:** 1/1 explicitly recorded in `coverage.unresolvedCalls` (not silently dropped).

> Note: This is a small synthetic unit fixture covering only the patterns above, not a real-world benchmark across arbitrary TypeScript codebases.

## Known Limitations

1. **Syntactic & intraprocedural only:** Cross-file dataflow, re-exported HTTP helpers, middleware/interceptors, and runtime URL construction are not traced.
2. **OpenAPI subset:** `oneOf`, `anyOf`, `not`, `if`/`then`/`else`, `discriminator`, `patternProperties`, complex/conflicting `allOf` merges, webhooks, callbacks, and non-JSON payload schemas are reported as `unsupported` rather than diffed deeply.
3. **TypeScript files only:** Scans `.ts`, `.tsx`, `.mts`, and `.cts` files; plain `.js`/`.jsx` consumers are skipped.
4. **No remote `$ref` resolution:** Multi-file OpenAPI bundles must be bundled locally beforehand.
5. **No semantic regex equivalence:** `pattern` and `format` changes are conservatively classified as `potential`.
6. **Cookie parameters are inferred from the spec only:** a changed `cookie` parameter is matched to the operation's calls and reported as `probable`. SchemaSuture does not inspect runtime `Cookie` headers, so it cannot confirm which cookie value a caller sends.

## Roadmap / Next Three Enhancements

1. **Cross-file client helper & re-export resolution:** Follow local TypeScript module imports (`import { api } from "./http"`) using a lightweight `ts.Program` symbol pass to reduce unresolved dynamic/wrapper calls.
2. **Polymorphic schema comparison (`oneOf` / `anyOf` + `discriminator`):** Match discriminated union variants cleanly by tag value instead of marking them `unsupported`.
3. **Self-contained static HTML report (`--format html`):** Emit a single offline HTML file with severity filtering and clickable source snippets for local review (no server required).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [issue tracker](https://github.com/Dewolf1/SchemaSuture/issues) for scoped starter tasks, enhancement proposals and acceptance criteria.

## License

[MIT](LICENSE)
