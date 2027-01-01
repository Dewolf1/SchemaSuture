import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { attachConsumerImpacts } from "../src/matcher.js";
import { scanConsumerDirectory } from "../src/scanner/astScanner.js";
import { DEFAULT_CONFIG, type ChangeRecord, type SchemaSutureConfig } from "../src/types.js";

const tempDirs: string[] = [];

function makeDir(prefix = "schemasuture-scan-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(overrides: Partial<SchemaSutureConfig> = {}): SchemaSutureConfig {
  return {
    ...DEFAULT_CONFIG,
    wrapperPatterns: [],
    ignorePaths: [],
    baseUrls: [],
    ...overrides
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TypeScript AST consumer scanner & matcher", () => {
  it("distinguishes HTTP methods, unrelated paths, dynamic URLs, and skips generated/node_modules", () => {
    const dir = makeDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });

    writeFileSync(
      join(dir, "src", "client.ts"),
      `const BASE = "https://api.example.com";

export async function removeItem(id: string) {
  return fetch(\`\${BASE}/items/\${id}\`, { method: "DELETE" });
}

export async function readItem(id: string) {
  const res = await fetch(\`\${BASE}/items/\${id}\`);
  const { title: itemTitle } = await res.json();
  return itemTitle;
}

export async function otherEndpoint() {
  return fetch(\`\${BASE}/unrelated/path\`);
}

export async function dynamicCall(getPath: () => string) {
  return fetch(getPath());
}
`,
      "utf8"
    );

    writeFileSync(
      join(dir, "src", "api.generated.ts"),
      `export const gen = () => fetch("https://api.example.com/items/1", { method: "DELETE" });\n`,
      "utf8"
    );

    writeFileSync(
      join(dir, "node_modules", "pkg", "index.ts"),
      `export const nm = () => fetch("https://api.example.com/items/1", { method: "DELETE" });\n`,
      "utf8"
    );

    const scan = scanConsumerDirectory(dir, makeConfig({ baseUrls: ["https://api.example.com"] }));
    expect(scan.coverage.filesScanned).toBe(1);
    expect(scan.coverage.dynamicCallsFound).toBe(1);

    const changes: ChangeRecord[] = [
      {
        id: "SS-1",
        ruleId: "operation-removed",
        severity: "breaking",
        method: "DELETE",
        path: "/items/{id}",
        pointer: "/paths/~1items~1{id}/delete",
        direction: "operation",
        summary: "DELETE removed",
        reason: "removed",
        impacts: []
      },
      {
        id: "SS-2",
        ruleId: "schema-property-removed",
        severity: "breaking",
        method: "GET",
        path: "/items/{id}",
        pointer: "/paths/~1items~1{id}/get/responses/200/content/application~1json/schema/properties/title",
        direction: "response",
        fieldPath: "title",
        summary: "title removed",
        reason: "removed",
        impacts: []
      }
    ];

    const matched = attachConsumerImpacts(changes, scan.calls);
    expect(matched[0]!.impacts).toHaveLength(1);
    expect(matched[0]!.impacts[0]!.line).toBe(4);
    expect(matched[0]!.impacts[0]!.confidence).toBe("confirmed");

    // Destructuring rename `{ title: itemTitle }` must still match `title`!
    expect(matched[1]!.impacts).toHaveLength(1);
    expect(matched[1]!.impacts[0]!.line).toBe(9);
    expect(matched[1]!.impacts[0]!.confidence).toBe("confirmed");
  });

  it("scans the first eligible path per inode without consuming the file limit twice", () => {
    const dir = makeDir();
    const target = join(dir, "client.ts");
    writeFileSync(target, 'fetch("/items/1", { method: "DELETE" });');
    symlinkSync(target, join(dir, "b.ts"));
    symlinkSync(target, join(dir, "a.ts"));
    linkSync(target, join(dir, "other.ts"));

    const scan = scanConsumerDirectory(dir, makeConfig());
    expect(scan.coverage.filesScanned).toBe(1);
    const limited = scanConsumerDirectory(dir, makeConfig({ maxFiles: 1 }));
    expect(limited.coverage.truncated).toBe(false);
    expect(limited.calls).toEqual(scan.calls);
    expect(scan.coverage.skipReasons["duplicate-file"]).toBe(3);
    expect(scan.calls.map((call) => call.file)).toEqual(["a.ts"]);
    const [change] = attachConsumerImpacts([{
      id: "SS-1",
      ruleId: "operation-removed",
      severity: "breaking",
      method: "DELETE",
      path: "/items/{id}",
      pointer: "/paths/~1items~1{id}/delete",
      direction: "operation",
      summary: "DELETE removed",
      reason: "removed",
      impacts: []
    }], scan.calls);
    expect(change!.impacts).toHaveLength(1);
  });

  it("refuses to follow symlinks pointing outside the consumer root", () => {
    const consumerDir = makeDir("schemasuture-root-");
    const outsideDir = makeDir("schemasuture-outside-");
    writeFileSync(
      join(outsideDir, "secret.ts"),
      `export const x = () => fetch("/secret/endpoint", { method: "DELETE" });\n`,
      "utf8"
    );
    writeFileSync(
      join(consumerDir, "safe.ts"),
      `export const y = () => fetch("/safe/endpoint");\n`,
      "utf8"
    );
    symlinkSync(join(outsideDir, "secret.ts"), join(consumerDir, "escape.ts"));

    const scan = scanConsumerDirectory(consumerDir, makeConfig());
    expect(scan.coverage.filesScanned).toBe(1);
    expect(scan.coverage.skipReasons["symlink-outside-root"]).toBe(1);
    expect(scan.calls.every((c) => c.file === "safe.ts")).toBe(true);
  });

  it("enforces maxFiles bound and marks report coverage as truncated", () => {
    const dir = makeDir();
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(dir, `f${i}.ts`), `export const a${i} = ${i};\n`, "utf8");
    }
    const scan = scanConsumerDirectory(dir, makeConfig({ maxFiles: 2 }));
    expect(scan.coverage.filesScanned).toBe(2);
    expect(scan.coverage.truncated).toBe(true);
    expect(scan.coverage.truncationReason).toContain("Maximum file limit");
  });

  it("computes measured precision & recall on a tiny labeled fixture", () => {
    // Ground-truth labeled consumer fixture for DELETE /v1/orders/{orderId}:
    // - Positive (should be flagged): L3 (fetch DELETE), L7 (axios.delete), L11 (wrapper DELETE)
    // - Negative (should NOT be flagged): L15 (GET same path), L19 (DELETE different path), L23 (dynamic URL)
    const dir = makeDir();
    writeFileSync(
      join(dir, "labeled.ts"),
      `import axios from "axios";
const api = { request: async (_opts: { method: string; url: string }) => null };
export const tpFetch = (id: string) => fetch(\`/v1/orders/\${id}\`, { method: "DELETE" }); // TP line 3
export const tpAxios = (id: string) => axios.delete(\`/v1/orders/\${id}\`); // TP line 4
export const tpWrap = (id: string) => api.request({ method: "DELETE", url: \`/v1/orders/\${id}\` }); // TP line 5
export const tnGet = (id: string) => fetch(\`/v1/orders/\${id}\`, { method: "GET" }); // TN line 6
export const tnOther = (id: string) => fetch(\`/v1/invoices/\${id}\`, { method: "DELETE" }); // TN line 7
export const dynFn = (build: () => string) => fetch(build(), { method: "DELETE" }); // Unresolved FN line 8
`,
      "utf8"
    );

    const scan = scanConsumerDirectory(
      dir,
      makeConfig({
        wrapperPatterns: [{ callee: "api.request", optionsArgIndex: 0 }]
      })
    );

    const change: ChangeRecord = {
      id: "SS-DEL",
      ruleId: "operation-removed",
      severity: "breaking",
      method: "DELETE",
      path: "/v1/orders/{orderId}",
      pointer: "/paths/~1v1~1orders~1{orderId}/delete",
      direction: "operation",
      summary: "Removed",
      reason: "Removed",
      impacts: []
    };

    const [result] = attachConsumerImpacts([change], scan.calls);
    const predictedLines = new Set(result!.impacts.map((i) => i.line));
    const expectedPositiveLines = new Set([3, 4, 5]);
    const expectedNegativeLines = new Set([6, 7]);

    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (const line of predictedLines) {
      if (expectedPositiveLines.has(line)) tp += 1;
      else fp += 1;
    }
    for (const line of expectedPositiveLines) {
      if (!predictedLines.has(line)) fn += 1;
    }
    for (const line of expectedNegativeLines) {
      expect(predictedLines.has(line)).toBe(false);
    }

    const precision = tp / (tp + fp);
    const recall = tp / (tp + fn);
    expect(tp).toBe(3);
    expect(fp).toBe(0);
    expect(fn).toBe(0);
    expect(precision).toBe(1);
    expect(recall).toBe(1);
    // And the dynamic call on line 8 is explicitly tracked as unresolved (not silently dropped).
    expect(scan.coverage.unresolvedCalls.some((u) => u.line === 8)).toBe(true);
  });
});
