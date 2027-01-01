import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareSpecs } from "../src/diff/comparator.js";
import { attachConsumerImpacts } from "../src/matcher.js";
import { loadOpenApiFile } from "../src/parser/loader.js";
import { normalizeSpec } from "../src/parser/normalizer.js";
import { scanConsumerDirectory } from "../src/scanner/astScanner.js";
import { DEFAULT_CONFIG, type ChangeRecord, type SchemaSutureConfig } from "../src/types.js";

const tempDirs: string[] = [];

function makeDir(prefix = "schemasuture-cookie-"): string {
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

function cookieSpec(sessionRequired: boolean): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: { title: "Cookie Profile API (Synthetic Fixture)", version: "1.0.0" },
    paths: {
      "/v1/profile": {
        get: {
          operationId: "getProfile",
          parameters: [
            {
              name: "session",
              in: "cookie",
              required: sessionRequired,
              schema: { type: "string" }
            }
          ],
          responses: {
            "200": {
              description: "Profile",
              content: { "application/json": { schema: { type: "object" } } }
            }
          }
        }
      }
    }
  };
}

function diffCookieChange(): ChangeRecord {
  const dir = makeDir();
  const oldPath = join(dir, "old.json");
  const newPath = join(dir, "new.json");
  writeFileSync(oldPath, JSON.stringify(cookieSpec(false)), "utf8");
  writeFileSync(newPath, JSON.stringify(cookieSpec(true)), "utf8");
  const normOld = normalizeSpec(loadOpenApiFile(oldPath), "baseline", {
    maxRefDepth: 16,
    maxRefExpansions: 100
  });
  const normNew = normalizeSpec(loadOpenApiFile(newPath), "proposed", {
    maxRefDepth: 16,
    maxRefExpansions: 100
  });
  const changes = compareSpecs(normOld, normNew);
  const change = changes.find((c) => c.ruleId === "parameter-became-required");
  expect(change).toBeDefined();
  expect(change!.parameterIn).toBe("cookie");
  return change!;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cookie parameter impact fixtures", () => {
  it("reports a matched call as probable and skips unrelated route or method", () => {
    const consumer = makeDir();
    writeFileSync(
      join(consumer, "client.ts"),
      [
        'fetch("/v1/profile");',
        'fetch("/v1/profile", { method: "POST" });',
        'fetch("/v1/other");'
      ].join("\n") + "\n",
      "utf8"
    );
    const scan = scanConsumerDirectory(consumer, makeConfig());
    expect(scan.calls).toHaveLength(3);

    const [matched] = attachConsumerImpacts([diffCookieChange()], scan.calls);
    expect(matched!.impacts).toHaveLength(1);
    const impact = matched!.impacts[0]!;
    // No cookie contents are inspected, so the impact stays probable.
    expect(impact.confidence).toBe("probable");
    expect(impact.line).toBe(1);
    expect(impact.why).toContain("GET /v1/profile");
  });

  it("documents that cookie changes are not runtime cookie inspection", () => {
    const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
    expect(readme).toMatch(/does not inspect runtime `Cookie` headers/i);
  });
});
