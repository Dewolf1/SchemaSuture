import { runCli as invokeCli } from "./run-cli.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SarifLog } from "../src/reporters/sarif.js";
import type { AnalysisReport } from "../src/types.js";

const DEMO_V1 = resolve("examples/openapi-v1.yaml");
const DEMO_V2 = resolve("examples/openapi-v2.yaml");
const DEMO_CONSUMER = resolve("examples/consumer");
const DEMO_CONFIG = resolve("examples/schema-suture.config.yaml");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "schemasuture-cli-"));
  tempDirs.push(dir);
  return dir;
}


afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SchemaSuture CLI integration", () => {
  it("runs deterministically on the demo fixture and produces valid JSON with impacts", () => {
    const r1 = invokeCli([
      "diff",
      DEMO_V1,
      DEMO_V2,
      "--consumer",
      DEMO_CONSUMER,
      "--config",
      DEMO_CONFIG,
      "--format",
      "json",
      "--fail-on",
      "none"
    ]);
    const r2 = invokeCli([
      "diff",
      DEMO_V1,
      DEMO_V2,
      "--consumer",
      DEMO_CONSUMER,
      "--config",
      DEMO_CONFIG,
      "--format",
      "json",
      "--fail-on",
      "none"
    ]);

    expect(r1.status).toBe(0);
    expect(r1.stdout).toBe(r2.stdout);

    const report = JSON.parse(r1.stdout) as AnalysisReport;
    expect(report.summary.breaking).toBe(6);
    expect(report.summary.potential).toBe(3);
    expect(report.summary.compatible).toBe(6);
    expect(report.summary.impactedChanges).toBe(9);
    expect(report.summary.confirmedImpacts).toBe(9);
    expect(report.summary.probableImpacts).toBe(3);
    expect(report.summary.unresolvedCalls).toBe(1);
    expect(report.summary.unsupportedConstructs).toBe(1);
    // Verify moved query->header parameter matched the axios call in orders.ts.
    const movedParam = report.changes.find((c) => c.ruleId === "parameter-location-changed");
    expect(movedParam?.impacts[0]?.file).toBe("src/orders.ts");
    expect(movedParam?.impacts[0]?.confidence).toBe("confirmed");
    // Verify `(await res.json()) as { ... }` reads matched email and fullName in checkout.ts.
    const nullEmail = report.changes.find(
      (c) => c.ruleId === "schema-nullability-changed" && c.fieldPath === "email"
    );
    expect(
      nullEmail?.impacts.some((i) => i.file === "src/checkout.ts" && i.confidence === "confirmed")
    ).toBe(true);
    // Generated file must have been skipped.
    const allFiles = report.changes.flatMap((c) => c.impacts.map((i) => i.file));
    expect(allFiles.some((f) => f.includes("api.generated.ts"))).toBe(false);
    // Unrelated external call must not be matched.
    expect(report.changes.flatMap((c) => c.impacts.map((i) => i.snippet)).some((s) => s.includes("status.example.org"))).toBe(false);
  });

  it("renders valid SARIF 2.1.0 with consistent rule references and physical locations", () => {
    const res = invokeCli([
      "diff",
      DEMO_V1,
      DEMO_V2,
      "--consumer",
      DEMO_CONSUMER,
      "--config",
      DEMO_CONFIG,
      "--format",
      "sarif",
      "--fail-on",
      "breaking"
    ]);

    expect(res.status).toBe(1);
    const sarif = JSON.parse(res.stdout) as SarifLog;
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toContain("sarif-schema-2.1.0.json");
    expect(sarif.runs).toHaveLength(1);
    const run = sarif.runs[0]!;
    const ruleIds = new Set(run.tool.driver.rules.map((r) => r.id));
    expect(run.results.length).toBeGreaterThan(0);
    for (const result of run.results) {
      expect(ruleIds.has(result.ruleId)).toBe(true);
      expect(["error", "warning", "note"]).toContain(result.level);
      const phys = result.locations[0]?.physicalLocation;
      expect(phys?.artifactLocation.uri.length).toBeGreaterThan(0);
      if (phys?.region) {
        expect(phys.region.startLine).toBeGreaterThanOrEqual(1);
        expect(phys.region.startColumn).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it("renders markdown and text reports and supports --out", () => {
    const dir = makeTempDir();
    const outFile = join(dir, "report.md");
    const md = invokeCli([
      "diff",
      DEMO_V1,
      DEMO_V2,
      "--consumer",
      DEMO_CONSUMER,
      "--config",
      DEMO_CONFIG,
      "--format",
      "markdown",
      "--fail-on",
      "none",
      "--out",
      outFile
    ]);
    expect(md.status).toBe(0);
    const written = readFileSync(outFile, "utf8");
    expect(written).toContain("# SchemaSuture Compatibility Report");
    expect(written).toContain("Consumer Evidence:");
    expect(written).toContain("Scan Coverage & Limitations");

    const txt = invokeCli([
      "diff",
      DEMO_V1,
      DEMO_V2,
      "--consumer",
      DEMO_CONSUMER,
      "--config",
      DEMO_CONFIG,
      "--format",
      "text",
      "--fail-on",
      "breaking"
    ]);
    expect(txt.status).toBe(1);
    expect(txt.stdout).toContain("[BREAKING]");
    expect(txt.stdout).toContain("[CONFIRMED]");
  });

  it("enforces documented exit codes 0, 1, and 2 across thresholds and invalid inputs", () => {
    const dir = makeTempDir();
    const potOld = join(dir, "pot-old.json");
    const potNew = join(dir, "pot-new.json");
    writeFileSync(
      potOld,
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "P", version: "1" },
        paths: {
          "/x": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { type: "object", properties: { s: { type: "string", enum: ["a"] } } }
                    }
                  }
                }
              }
            }
          }
        }
      })
    );
    writeFileSync(
      potNew,
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "P", version: "2" },
        paths: {
          "/x": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { type: "object", properties: { s: { type: "string", enum: ["a", "b"] } } }
                    }
                  }
                }
              }
            }
          }
        }
      })
    );

    // Potential-only change passes --fail-on breaking (0), fails --fail-on potential (1)
    expect(invokeCli(["diff", potOld, potNew, "--fail-on", "breaking"]).status).toBe(0);
    expect(invokeCli(["diff", potOld, potNew, "--fail-on", "potential"]).status).toBe(1);
    expect(invokeCli(["diff", potOld, potNew, "--fail-on", "none"]).status).toBe(0);

    // Invalid inputs exit 2
    expect(invokeCli(["diff", "missing-a.yaml", "missing-b.yaml"]).status).toBe(2);
    expect(invokeCli(["unknown"]).status).toBe(2);
    expect(invokeCli(["diff", DEMO_V1, DEMO_V2, "--format", "xml"]).status).toBe(2);
  });
});
