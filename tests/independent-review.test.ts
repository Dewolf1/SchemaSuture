import { runCli } from "./run-cli.js";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { walkConsumerDirectory } from "../src/scanner/walker.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { compareSpecs } from "../src/diff/comparator.js";
import { SchemaSutureError } from "../src/errors.js";
import { attachConsumerImpacts } from "../src/matcher.js";
import { loadOpenApiFile } from "../src/parser/loader.js";
import { normalizeSpec } from "../src/parser/normalizer.js";
import { formatMarkdownReport } from "../src/reporters/markdown.js";
import type { SarifLog } from "../src/reporters/sarif.js";
import { scanConsumerDirectory } from "../src/scanner/astScanner.js";
import { DEFAULT_CONFIG, type AnalysisReport, type ChangeRecord, type SchemaSutureConfig } from "../src/types.js";

vi.mock("../src/scanner/walker.js", { spy: true });

const CLEARLEDGER_DIR = resolve("tests/fixtures/clearledger");

const tempDirs: string[] = [];

function makeDir(prefix = "schemasuture-indep-"): string {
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

function diffRaw(oldSpec: Record<string, unknown>, newSpec: Record<string, unknown>) {
  const dir = makeDir();
  const oldPath = join(dir, "old.json");
  const newPath = join(dir, "new.json");
  writeFileSync(oldPath, JSON.stringify(oldSpec), "utf8");
  writeFileSync(newPath, JSON.stringify(newSpec), "utf8");
  const normOld = normalizeSpec(loadOpenApiFile(oldPath), "baseline", {
    maxRefDepth: 16,
    maxRefExpansions: 100
  });
  const normNew = normalizeSpec(loadOpenApiFile(newPath), "proposed", {
    maxRefDepth: 16,
    maxRefExpansions: 100
  });
  return {
    changes: compareSpecs(normOld, normNew),
    unsupportedOld: normOld.unsupported,
    unsupportedNew: normNew.unsupported
  };
}


function materializeClearLedgerConsumer(): string {
  const dir = makeDir("clearledger-consumer-");
  mkdirSync(join(dir, "src"), { recursive: true });
  copyFileSync(
    join(CLEARLEDGER_DIR, "consumer/src/http.ts.fixture"),
    join(dir, "src/http.ts")
  );
  copyFileSync(
    join(CLEARLEDGER_DIR, "consumer/src/invoices.ts.fixture"),
    join(dir, "src/invoices.ts")
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Independent OpenAPI compatibility & ref safety regressions", () => {
  it("preserves enum, constraint, and array item semantics inside allOf $ref wrappers", () => {
    const build = (schemas: Record<string, unknown>) => ({
      openapi: "3.0.3",
      info: { title: "AllOfRef", version: "1" },
      paths: {
        "/orders": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      status: { allOf: [{ $ref: "#/components/schemas/Status" }], description: "status" },
                      code: { allOf: [{ $ref: "#/components/schemas/Code" }] },
                      tags: { allOf: [{ $ref: "#/components/schemas/Tags" }] }
                    }
                  }
                }
              }
            },
            responses: { "200": { description: "ok" } }
          }
        }
      },
      components: { schemas }
    });

    const { changes } = diffRaw(
      build({
        Status: { type: "string", enum: ["a", "b", "c"] },
        Code: { type: "string", minLength: 2, pattern: "^[a-z]+$" },
        Tags: { type: "array", items: { type: "string", enum: ["x", "y"] }, minItems: 1 }
      }),
      build({
        Status: { type: "string", enum: ["a"] },
        Code: { type: "string", minLength: 5, pattern: "^[0-9]+$" },
        Tags: { type: "array", items: { type: "string", enum: ["x"] }, minItems: 3 }
      })
    );

    expect(
      changes.find((c) => c.fieldPath === "status" && c.ruleId === "schema-enum-value-removed")?.severity
    ).toBe("breaking");
    expect(
      changes.find((c) => c.fieldPath === "code" && c.ruleId === "schema-constraint-tightened")?.severity
    ).toBe("breaking");
    expect(
      changes.find((c) => c.fieldPath === "code" && c.ruleId === "schema-pattern-changed")?.severity
    ).toBe("potential");
    expect(
      changes.find((c) => c.fieldPath === "tags" && c.ruleId === "schema-constraint-tightened")?.severity
    ).toBe("breaking");
    expect(
      changes.find((c) => c.fieldPath === "tags[]" && c.ruleId === "schema-enum-value-removed")?.severity
    ).toBe("breaking");
  });

  it("treats string -> null as breaking in both request and response directions", () => {
    const build = (field: Record<string, unknown>) => ({
      openapi: "3.1.0",
      info: { title: "NullOnly", version: "1" },
      paths: {
        "/x": {
          post: {
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { name: field } } } }
            },
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", properties: { name: field } } } }
              }
            }
          }
        }
      }
    });

    const { changes } = diffRaw(build({ type: "string" }), build({ type: "null" }));
    expect(
      changes.find((c) => c.direction === "request" && c.fieldPath === "name" && c.severity === "breaking")
    ).toBeDefined();
    expect(
      changes.find((c) => c.direction === "response" && c.fieldPath === "name" && c.severity === "breaking")
    ).toBeDefined();
  });

  it("applies directional widening/narrowing to OpenAPI 3.1 multi-type arrays", () => {
    const build = (types: string[]) => ({
      openapi: "3.1.0",
      info: { title: "MultiType", version: "1" },
      paths: {
        "/x": {
          post: {
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { v: { type: types } } } } }
            },
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", properties: { rv: { type: types } } } } }
              }
            }
          }
        }
      }
    });

    const widen = diffRaw(build(["string"]), build(["string", "integer"])).changes;
    expect(widen.find((c) => c.direction === "request" && c.fieldPath === "v")?.severity).toBe("compatible");
    expect(widen.find((c) => c.direction === "response" && c.fieldPath === "rv")?.severity).toBe("breaking");

    const narrow = diffRaw(build(["string", "integer"]), build(["string"])).changes;
    expect(narrow.find((c) => c.direction === "request" && c.fieldPath === "v")?.severity).toBe("breaking");
    expect(narrow.find((c) => c.direction === "response" && c.fieldPath === "rv")?.severity).toBe("compatible");
  });

  it("detects added/removed const, removed uniqueItems, removed items, additionalProperties:false removal, and response header requiredness", () => {
    const oldSpec = {
      openapi: "3.1.0",
      info: { title: "Edge", version: "1" },
      paths: {
        "/x": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      kind: { type: "string" },
                      oldField: { type: "string" },
                      ids: { type: "array", uniqueItems: true, items: { type: "string" } }
                    }
                  }
                }
              }
            },
            responses: {
              "200": {
                description: "ok",
                headers: {
                  "X-Req-Id": { required: true, schema: { type: "string" } }
                },
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        list: { type: "array", uniqueItems: true, items: { type: "string" } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const newSpec = {
      openapi: "3.1.0",
      info: { title: "Edge", version: "2" },
      paths: {
        "/x": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      kind: { type: "string", const: "v2" },
                      ids: { type: "array" }
                    }
                  }
                }
              }
            },
            responses: {
              "200": {
                description: "ok",
                headers: {
                  "X-Req-Id": { required: false, schema: { type: "string" } }
                },
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        list: { type: "array" }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    };

    const { changes } = diffRaw(oldSpec, newSpec);
    expect(changes.find((c) => c.ruleId === "schema-const-added" && c.fieldPath === "kind")?.severity).toBe("breaking");
    expect(changes.find((c) => c.ruleId === "schema-property-removed" && c.fieldPath === "oldField")?.severity).toBe("breaking");
    expect(changes.find((c) => c.ruleId === "schema-unique-items-changed" && c.fieldPath === "ids")?.severity).toBe("compatible");
    expect(changes.find((c) => c.ruleId === "schema-unique-items-changed" && c.fieldPath === "list")?.severity).toBe("potential");
    expect(changes.find((c) => c.ruleId === "schema-items-removed" && c.fieldPath === "ids")?.severity).toBe("compatible");
    expect(changes.find((c) => c.ruleId === "schema-items-removed" && c.fieldPath === "list")?.severity).toBe("potential");
    expect(changes.find((c) => c.ruleId === "response-header-became-optional")?.severity).toBe("breaking");
  });

  it("handles Object.prototype property names safely without collisions", () => {
    const build = (props: Record<string, unknown>, useAllOf: boolean) => ({
      openapi: "3.0.3",
      info: { title: "Proto", version: "1" },
      paths: {
        "/x": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: useAllOf
                      ? { allOf: [{ type: "object", properties: props }] }
                      : { type: "object", properties: props }
                  }
                }
              }
            }
          }
        }
      }
    });

    const { changes, unsupportedNew } = diffRaw(
      build({}, false),
      build({ toString: { type: "string" } }, true)
    );
    expect(unsupportedNew.some((u) => u.kind === "schema-allOf-override")).toBe(false);
    expect(changes.find((c) => c.fieldPath === "toString" && c.ruleId === "schema-property-added-optional")).toBeDefined();
  });

  it("rejects non-slash URL schemes and enforces YAML alias limits in config", () => {
    try {
      loadOpenApiFile("file:/synthetic/input.yaml");
      expect.fail("expected file: URL to throw");
    } catch (e) {
      expect(e).toBeInstanceOf(SchemaSutureError);
      expect((e as SchemaSutureError).code).toBe("REMOTE_SPEC_DISALLOWED");
    }

    try {
      loadOpenApiFile("data:application/json,{}");
      expect.fail("expected data: URL to throw");
    } catch (e) {
      expect(e).toBeInstanceOf(SchemaSutureError);
      expect((e as SchemaSutureError).code).toBe("REMOTE_SPEC_DISALLOWED");
    }

    const dir = makeDir();
    const cfgPath = join(dir, "alias.yaml");
    // 60 alias expansions exceeds the documented maxAliasCount: 50 limit.
    const refs = Array.from({ length: 60 }, () => "*a").join(", ");
    writeFileSync(cfgPath, `baseUrls:\n  - &a "https://example.com"\nignorePaths: [${refs}]\n`, "utf8");
    expect(() => loadConfig(cfgPath)).toThrow(SchemaSutureError);
  });

  it("detects chained recursive $refs immediately and merges OpenAPI 3.1 sibling required arrays", () => {
    const dir = makeDir();
    const chainPath = join(dir, "chain.json");
    writeFileSync(
      chainPath,
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Chain", version: "1" },
        paths: {
          "/t": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: { "application/json": { schema: { $ref: "#/components/schemas/Entry" } } }
                }
              }
            }
          }
        },
        components: {
          schemas: {
            Entry: { $ref: "#/components/schemas/Node" },
            Node: {
              type: "object",
              required: ["id"],
              properties: { id: { type: "string" }, next: { $ref: "#/components/schemas/Node" } }
            }
          }
        }
      })
    );
    const normChain = normalizeSpec(loadOpenApiFile(chainPath), "baseline", {
      maxRefDepth: 16,
      maxRefExpansions: 100
    });
    const cyclic = normChain.unsupported.find((u) => u.kind === "cyclic-ref");
    expect(cyclic).toBeDefined();
    expect(cyclic?.pointer).toBe("/paths/~1t/get/responses/200/content/application~1json/schema/properties/next");

    const sibPath = join(dir, "sib.json");
    writeFileSync(
      sibPath,
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "Sib", version: "1" },
        paths: {
          "/u": {
            post: {
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Base", required: ["extra"] }
                  }
                }
              },
              responses: { "200": { description: "ok" } }
            }
          }
        },
        components: {
          schemas: {
            Base: {
              type: "object",
              required: ["id"],
              properties: { id: { type: "string" }, extra: { type: "string" } }
            }
          }
        }
      })
    );
    const normSib = normalizeSpec(loadOpenApiFile(sibPath), "baseline", {
      maxRefDepth: 16,
      maxRefExpansions: 100
    });
    expect(normSib.operations["POST /u"]?.requestBody?.content["application/json"]?.schema?.required).toEqual([
      "extra",
      "id"
    ]);
  });
});

describe("Independent scanner, matcher & boundary regressions", () => {
  it("does not match unrelated origins when config.baseUrls is configured", () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "origins.ts"),
      `import axios from "axios";
export const other = () => axios.get("https://unrelated-vendor.example.org/v1/users/42");
export const mine = () => axios.get("https://api.meridian.example.com/v1/users/42");
`,
      "utf8"
    );
    const scan = scanConsumerDirectory(
      dir,
      makeConfig({ baseUrls: ["https://api.meridian.example.com"] })
    );
    expect(scan.calls).toHaveLength(1);
    expect(scan.calls[0]?.rawUrl).toBe("https://api.meridian.example.com/v1/users/42");
  });

  it("isolates lexical scopes for const bindings and axios instances and treats reassigned let as unresolved", () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "scope.ts"),
      `import axios from "axios";
export function first() {
  const endpoint = "/v1/orders";
  const http = axios.create({ baseURL: "https://other.example.org" });
  return Promise.all([
    fetch(endpoint, { method: "DELETE" }),
    http.get("/v1/users/1")
  ]);
}
export function second() {
  const endpoint = "/v1/invoices";
  const http = axios.create({ baseURL: "https://api.meridian.example.com" });
  return Promise.all([
    fetch(endpoint),
    http.get("/v1/health")
  ]);
}
export function reassigned(flag: boolean) {
  let url = "/v1/orders";
  if (flag) {
    url = "/v1/health";
  }
  return fetch(url, { method: "DELETE" });
}
`,
      "utf8"
    );
    const scan = scanConsumerDirectory(
      dir,
      makeConfig({ baseUrls: ["https://api.meridian.example.com"] })
    );
    const byLine = new Map(scan.calls.map((c) => [c.line, c]));
    expect(byLine.get(6)?.normalizedPath).toBe("/v1/orders");
    expect(byLine.get(6)?.method).toBe("DELETE");
    // Line 7 points to other.example.org while baseUrls is api.meridian.example.com -> excluded.
    expect(byLine.get(7)).toBeUndefined();
    expect(byLine.get(14)?.normalizedPath).toBe("/v1/invoices");
    expect(byLine.get(15)?.normalizedPath).toBe("/v1/health");
    expect(scan.coverage.unresolvedCalls.some((u) => u.line === 23)).toBe(true);
  });

  it("flags dynamic methods, non-inline fetch options, and dynamic template prefix/suffix as unresolved", () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "dynamic.ts"),
      `declare const IMPORTED_BASE: string;
export const dynMethod = (m: string) => fetch("/v1/orders/1", { method: m });
export const varOpts = () => {
  const opts = { method: "DELETE" };
  return fetch("/v1/orders/2", opts);
};
export const dynWrapMethod = (m: string) => api.request({ method: m, url: "/v1/orders/3" });
export const importedBase = (id: string) => fetch(\`\${IMPORTED_BASE}/v1/orders/\${id}\`);
export const dynamicSuffix = (id: string, qs: string) => fetch(\`/v1/orders/\${id}\${qs}\`);
export const dynamicQs = (params: URLSearchParams) => fetch(\`/v1/orders?\${params.toString()}\`);
`,
      "utf8"
    );
    const scan = scanConsumerDirectory(
      dir,
      makeConfig({ wrapperPatterns: [{ callee: "api.request", optionsArgIndex: 0 }] })
    );
    const unresolvedLines = new Set(scan.coverage.unresolvedCalls.map((u) => u.line));
    expect(unresolvedLines.has(2)).toBe(true);
    expect(unresolvedLines.has(5)).toBe(true);
    expect(unresolvedLines.has(7)).toBe(true);
    expect(unresolvedLines.has(8)).toBe(true);
    expect(unresolvedLines.has(9)).toBe(true);

    const qsCall = scan.calls.find((c) => c.line === 10);
    expect(qsCall).toBeDefined();
    expect(qsCall?.queryParamsLiteralKnown).toBe(false);
  });

  it("handles nested request body properties, shadowed fetch res bindings, inline nested JSON reads, axios instance .request(), and strict array matching", () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "deep.ts"),
      `import axios from "axios";
const http = axios.create({ baseURL: "https://api.meridian.example.com" });
export async function nestedReq() {
  return fetch("/v1/customers", {
    method: "POST",
    body: JSON.stringify({ address: { city: "NYC" } })
  });
}
export async function shadowedRes() {
  const res = await fetch("/v1/a");
  const inner = async () => {
    const res = await fetch("/v1/b");
    const d = await res.json();
    return d.secret;
  };
  return [res.status, inner];
}
export async function inlineNestedJson() {
  const res = await fetch("/v1/users/1");
  return (await res.json()).profile.fullName;
}
export async function axiosReq() {
  return http.request({ method: "DELETE", url: "/v1/orders/1" });
}
`,
      "utf8"
    );
    const scan = scanConsumerDirectory(
      dir,
      makeConfig({ baseUrls: ["https://api.meridian.example.com"] })
    );

    const callA = scan.calls.find((c) => c.normalizedPath === "/v1/a");
    expect(callA?.responseReads.map((r) => r.fieldPath)).not.toContain("secret");

    const callUser = scan.calls.find((c) => c.normalizedPath === "/v1/users/1");
    expect(callUser?.responseReads.map((r) => r.fieldPath)).toContain("profile.fullName");

    const callAxiosReq = scan.calls.find((c) => c.method === "DELETE" && c.normalizedPath === "/v1/orders/1");
    expect(callAxiosReq).toBeDefined();

    const nestedReqChange: ChangeRecord = {
      id: "SS-NEST",
      ruleId: "schema-property-added-required",
      severity: "breaking",
      method: "POST",
      path: "/v1/customers",
      pointer: "/p",
      direction: "request",
      fieldPath: "address.zip",
      summary: "address.zip required",
      reason: "required",
      impacts: []
    };
    const [nestedMatched] = attachConsumerImpacts([nestedReqChange], scan.calls);
    expect(nestedMatched!.impacts).toHaveLength(1);
    expect(nestedMatched!.impacts[0]!.confidence).toBe("confirmed");

    const arrChange: ChangeRecord = {
      id: "SS-ARR",
      ruleId: "schema-property-removed",
      severity: "breaking",
      method: "GET",
      path: "/v1/items",
      pointer: "/q",
      direction: "response",
      fieldPath: "items[].id",
      summary: "items[].id removed",
      reason: "removed",
      impacts: []
    };
    const fakeCall = {
      ...callUser!,
      method: "GET" as const,
      normalizedPath: "/v1/items",
      responseReads: [{ fieldPath: "items.id", line: 1, column: 1, snippet: "x.items.id" }]
    };
    const [arrMatched] = attachConsumerImpacts([arrChange], [fakeCall]);
    expect(arrMatched!.impacts.map((impact) => impact.confidence)).toEqual(["probable"]);
  });

  it("blocks symlinks pointing into skipped directories like node_modules inside root", () => {
    const root = makeDir();
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "evil.ts"), `fetch("/v1/orders", { method: "DELETE" });\n`);
    symlinkSync(join(root, "node_modules", "pkg", "evil.ts"), join(root, "alias_nm.ts"));

    const scan = scanConsumerDirectory(root, makeConfig());
    expect(scan.coverage.filesScanned).toBe(0);
    expect(scan.calls).toHaveLength(0);
  });
});

describe("Independent CLI, SARIF, Markdown & realistic ClearLedger fixture", () => {
  it("rejects empty option values, encodes SARIF URIs, points removed items at baseline, and fences backticks in Markdown", () => {
    expect(
      runCli(["diff", "examples/openapi-v1.yaml", "examples/openapi-v2.yaml", "--consumer="]).status
    ).toBe(2);

    const dir = makeDir("ss space ");
    const v1 = join(dir, "old spec.yaml");
    const v2 = join(dir, "new spec.yaml");
    writeFileSync(v1, "openapi: 3.0.3\npaths:\n  /a:\n    get:\n      responses: { '200': { description: ok } }\n");
    writeFileSync(v2, "openapi: 3.0.3\npaths: {}\n");
    const res = runCli(["diff", v1, v2, "--format", "sarif", "--fail-on", "none"]);
    expect(res.status).toBe(0);
    const sarif = JSON.parse(res.stdout) as SarifLog;
    const uri = sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri ?? "";
    expect(uri).not.toContain(" ");
    expect(uri).toContain("old%20spec.yaml");

    const mdReport: AnalysisReport = {
      schemaVersion: "1.0.0",
      tool: { name: "schema-suture", version: "0.1.0" },
      inputs: {
        baseline: "a.yaml",
        proposed: "b.yaml",
        consumer: "c",
        baselineOpenApiVersion: "3.0.3",
        proposedOpenApiVersion: "3.0.3"
      },
      summary: {
        totalChanges: 1,
        breaking: 1,
        potential: 0,
        compatible: 0,
        impactedChanges: 1,
        totalImpacts: 1,
        confirmedImpacts: 1,
        probableImpacts: 0,
        unresolvedCalls: 0,
        unsupportedConstructs: 0,
        thresholdBreached: true,
        failOn: "breaking",
        exitCode: 1
      },
      changes: [
        {
          id: "SS-1",
          ruleId: "operation-removed",
          severity: "breaking",
          method: "GET",
          path: "/a",
          pointer: "/paths/~1a/get",
          direction: "operation",
          summary: "removed",
          reason: "removed",
          impacts: [
            {
              file: "x.ts",
              line: 1,
              column: 1,
              snippet: "const s = ```md```; fetch('/a')",
              matchKind: "fetch",
              confidence: "confirmed",
              why: "match"
            }
          ]
        }
      ],
      unsupported: [],
      coverage: {
        consumerDir: "c",
        filesScanned: 1,
        filesSkipped: 0,
        skipReasons: {},
        callsFound: 1,
        resolvedCallsFound: 1,
        dynamicCallsFound: 0,
        wrapperCallsFound: 0,
        unresolvedCalls: [],
        truncated: false,
        limits: { maxFiles: 10, maxFileSizeBytes: 1000, maxScanMs: 1000 },
        limitations: []
      }
    };
    const md = formatMarkdownReport(mdReport);
    expect(md).toContain("````ts\nconst s = ```md```; fetch('/a')\n````");
  });

  it("evaluates the independently designed ClearLedger synthetic fixture through the real CLI", () => {
    const consumerDir = materializeClearLedgerConsumer();
    const res = runCli([
      "diff",
      join(CLEARLEDGER_DIR, "openapi-v1.yaml"),
      join(CLEARLEDGER_DIR, "openapi-v2.yaml"),
      "--consumer",
      consumerDir,
      "--config",
      join(CLEARLEDGER_DIR, "config.yaml"),
      "--format",
      "json",
      "--fail-on",
      "breaking"
    ]);

    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout) as AnalysisReport;
    const findChange = (method: string, path: string, ruleId: string, fieldPath?: string) =>
      report.changes.find(
        (c) =>
          c.method === method &&
          c.path === path &&
          c.ruleId === ruleId &&
          (fieldPath === undefined || c.fieldPath === fieldPath)
      );

    // Contract checks including allOf-$ref enum, const changed, nested required field, uniqueItems removed, response header optional, additionalProperties:false removal, recursive tree node
    expect(findChange("POST", "/v2/invoices", "schema-enum-value-removed", "state")?.severity).toBe("breaking");
    expect(findChange("POST", "/v2/invoices", "schema-const-changed", "currency")?.severity).toBe("breaking");
    expect(findChange("POST", "/v2/invoices", "schema-property-removed", "legacyMemo")?.severity).toBe("breaking");
    expect(
      findChange("POST", "/v2/invoices", "schema-property-added-required", "billingAddress.postalCode")?.severity
    ).toBe("breaking");
    expect(findChange("GET", "/v2/invoices", "response-header-became-optional")?.severity).toBe("breaking");
    expect(findChange("GET", "/v2/invoices", "schema-unique-items-changed", "items[].tags")?.severity).toBe("potential");
    expect(findChange("GET", "/v2/categories/tree", "schema-property-removed", "name")?.severity).toBe("breaking");
    expect(report.unsupported.some((u) => u.kind === "cyclic-ref")).toBe(true);
    expect(report.unsupported.some((u) => u.kind === "schema-oneOf")).toBe(true);

    // Consumer matching checks
    const delOp = findChange("DELETE", "/v2/invoices/{invoiceId}", "operation-removed");
    const delLines = new Set(delOp?.impacts.map((i) => i.line) ?? []);
    expect(delLines.has(9)).toBe(true); // fetch DELETE
    expect(delLines.has(56)).toBe(true); // axios.create().request DELETE
    expect(delLines.has(16)).toBe(false); // unrelated vendor must NOT match!

    const nullEmail = findChange("GET", "/v2/invoices/{invoiceId}", "schema-nullability-changed", "customerEmail");
    expect(nullEmail?.impacts.some((i) => i.line === 22 && i.confidence === "confirmed")).toBe(true);

    const apiVer = findChange("GET", "/v2/invoices", "parameter-added-required");
    // Line 27 uses dynamic URLSearchParams -> must be probable, NOT confirmed!
    expect(apiVer?.impacts.some((i) => i.line === 27 && i.confidence === "probable")).toBe(true);

    const postalReq = findChange("POST", "/v2/invoices", "schema-property-added-required", "billingAddress.postalCode");
    expect(postalReq?.impacts.some((i) => i.line === 35 && i.confidence === "confirmed")).toBe(true);

    const treeRemoved = findChange("GET", "/v2/categories/tree", "schema-property-removed", "name");
    expect(treeRemoved?.impacts.some((i) => i.line === 89 && i.confidence === "confirmed")).toBe(true);

    // Known hard cases: imported base URL & dynamic method must be explicitly recorded as unresolved!
    const unresolvedLines = new Set(report.coverage.unresolvedCalls.map((u) => u.line));
    expect(unresolvedLines.has(66)).toBe(true); // imported BILLING_API_BASE
    expect(unresolvedLines.has(71)).toBe(true); // dynamic method

    // Verify deterministic re-run
    const res2 = runCli([
      "diff",
      join(CLEARLEDGER_DIR, "openapi-v1.yaml"),
      join(CLEARLEDGER_DIR, "openapi-v2.yaml"),
      "--consumer",
      consumerDir,
      "--config",
      join(CLEARLEDGER_DIR, "config.yaml"),
      "--format",
      "json",
      "--fail-on",
      "breaking"
    ]);
    expect(res2.stdout).toBe(res.stdout);
    // Double-check clearledger file content wasn't mutated
    expect(readFileSync(join(CLEARLEDGER_DIR, "config.yaml"), "utf8")).toContain("clearledger");
  });
});

describe("Independent gate and evidence controls", () => {
  function envelope(schema: unknown) {
    const content = { "application/json": { schema } };
    return { openapi: "3.1.0", paths: { "/batch": { post: {
      requestBody: { content }, responses: { "200": { description: "ok", content } }
    } } } };
  }

  it("compares required names even when properties are unspecified", () => {
    const before = envelope({ type: "object", required: ["cursor"] });
    const after = envelope({ type: "object", required: ["ticket"] });
    const { changes } = diffRaw(before, after);
    expect(changes.map(c => [c.direction, c.fieldPath, c.severity]).sort()).toEqual([
      ["request", "cursor", "compatible"], ["request", "ticket", "breaking"],
      ["response", "cursor", "breaking"], ["response", "ticket", "compatible"]
    ].sort());
  });

  it("gives distinct IDs to simultaneous equal-valued length bounds", () => {
    const { changes } = diffRaw(envelope({ type: "string" }), envelope({ type: "string", minLength: 3, maxLength: 3 }));
    expect(changes).toHaveLength(4);
    expect(new Set(changes.map(c => c.id)).size).toBe(4);
  });

  it("reports boolean false schemas for manual review", () => {
    const result = diffRaw(envelope(true), envelope(false));
    expect(result.unsupportedNew.map(u => u.pointer).sort()).toEqual([
      "/paths/~1batch/post/requestBody/content/application~1json/schema",
      "/paths/~1batch/post/responses/200/content/application~1json/schema"
    ]);
  });

  it("distinguishes one endpoint from an SDK wrapper, a shadowed fetch and a computed method", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "service.ts"), [
      'class Service { drop(id: string) { return this.http.delete(`/batch/${id}`); } }',
      'function local(fetch: (x: string) => void) { fetch("/batch"); }',
      'function options(opts: RequestInit) { return fetch("/batch", { ...opts }); }',
      'fetch("/batch");'
    ].join("\n"));
    const scan = scanConsumerDirectory(dir, makeConfig({
      wrapperPatterns: [{ callee: "this.http.delete", method: "DELETE", urlArgIndex: 0 }]
    }));
    expect(scan.calls.map(c => [c.line, c.method, c.normalizedPath])).toEqual([
      [1, "DELETE", "/batch/{}"], [4, "GET", "/batch"]
    ]);
    expect(scan.coverage.unresolvedCalls.map(c => [c.line, c.method])).toEqual([[3, "UNKNOWN"]]);
  });
  it("compares inclusive and exclusive bounds as one effective interval end", () => {
    const strict = envelope({ type: "number", exclusiveMinimum: 5, maximum: 9 });
    const wider = envelope({ type: "number", minimum: 5, exclusiveMaximum: 10 });
    const { changes } = diffRaw(strict, wider);
    expect(changes.filter(c => c.direction === "request").map(c => c.severity)).toEqual(["compatible", "compatible"]);
    expect(changes.filter(c => c.direction === "response").map(c => c.severity)).toEqual(["potential", "potential"]);
  });

  it("keeps read-only and write-only required properties in their respective directions", () => {
    const before = envelope({ type: "object" });
    const after = envelope({ type: "object", required: ["receipt", "submission"],
      properties: { receipt: { type: "string", readOnly: true }, submission: { type: "string", writeOnly: true } }
    });
    expect(diffRaw(before, after).changes.map(c => [c.direction, c.fieldPath, c.severity]).sort()).toEqual([
      ["request", "submission", "breaking"], ["response", "receipt", "compatible"]
    ]);
  });

  it("does not report a removed status when the proposed response is an external ref", () => {
    const oldSpec = envelope({ type: "number" });
    const newSpec = { openapi: "3.1.0", paths: { "/batch": { post: {
      requestBody: oldSpec.paths["/batch"].post.requestBody,
      responses: { "200": { $ref: "https://schema.example.invalid/response.json" } }
    } } } };
    const result = diffRaw(oldSpec, newSpec);
    expect(result.unsupportedNew.map(u => u.kind)).toEqual(["external-ref"]);
    expect(result.changes).toEqual([]);
  });

  it("rejects malformed operation objects instead of inferring a removal", () => {
    const dir = makeDir();
    const spec = join(dir, "bad.json");
    writeFileSync(spec, JSON.stringify({ openapi: "3.0.3", paths: { "/batch": { post: [] } } }));
    const r = runCli(["diff", spec, spec]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("/paths/~1batch/post");
    expect(r.stdout).toBe("");
  });

  it("preserves input files when the report destination aliases a spec", () => {
    const dir = makeDir();
    const baseline = join(dir, "contract.json");
    const content = JSON.stringify(envelope({ type: "string" }));
    writeFileSync(baseline, content);
    const alias = join(dir, "report.json");
    symlinkSync(baseline, alias);
    const r = runCli(["diff", baseline, baseline, "--out", alias]);
    expect(r.status).toBe(2);
    expect(readFileSync(baseline, "utf8")).toBe(content);
  });

  it("attributes a concrete ID while excluding a competing literal route and wrong method", () => {
    const dir = makeDir();
    const pathItem = { get: { responses: { "200": { description: "ok" } } } };
    const spec = (paths: Record<string, unknown>) => JSON.stringify({ openapi: "3.0.3", paths });
    const before = join(dir, "a.json"), after = join(dir, "b.json");
    writeFileSync(before, spec({ "/batch/self": pathItem, "/batch/{id}": pathItem }));
    writeFileSync(after, spec({ "/batch/self": pathItem }));
    writeFileSync(join(dir, "routes.ts"), ['fetch("/batch/42");','fetch("/batch/self");','fetch("/batch/42", {method: "DELETE"});'].join("\n"));
    const r = runCli(["diff", before, after, "--consumer", dir, "--format", "json"]);
    expect(r.status).toBe(1);
    expect((JSON.parse(r.stdout) as AnalysisReport).changes[0]?.impacts.map(i => i.line)).toEqual([1]);
  });

  it("limits enum impact confirmation to a removed literal", () => {
    const dir = makeDir();
    const status = (values: string[]) => envelope({ type: "object", properties: { status: { type: "string", enum: values } } });
    const changes = diffRaw(status(["draft", "released"]), status(["released"])).changes;
    const examples = ['"released"', '"draft"', "state"];
    writeFileSync(join(dir, "client.ts"), examples.map(value =>
      `fetch("/batch", { method: "POST", body: JSON.stringify({ status: ${value} }) });`
    ).join("\n"));
    const scan = scanConsumerDirectory(dir, makeConfig());
    const result = attachConsumerImpacts(changes, scan.calls).find(c => c.direction === "request");
    expect(result?.impacts.map(i => [i.line, i.confidence])).toEqual([[2, "confirmed"], [3, "probable"]]);
  });

  it("treats null alone as a member of a nullable union and ignores the 3.0 nullable keyword in 3.1", () => {
    const widened = diffRaw(envelope({ type: "null" }), envelope({ type: ["null", "string"] })).changes;
    expect(widened.map(c => [c.direction, c.severity]).sort()).toEqual([["request", "compatible"], ["response", "breaking"]]);
    expect(diffRaw(envelope({ type: "string" }), envelope({ type: "string", nullable: true })).changes).toEqual([]);
  });

  it("flags overlapping ref-sibling and complex allOf constraints instead of silently dropping them", () => {
    const ref = { $ref: "#/components/schemas/Code", minLength: 1 };
    const before = { ...envelope(ref), components: { schemas: { Code: { type: "string", minLength: 4 } } } };
    const after = envelope({ allOf: [{ type: "string", enum: ["draft"] }, { type: "string", maxLength: 10 }] });
    const { unsupportedOld, unsupportedNew } = diffRaw(before, after);
    expect(unsupportedOld.some(u => u.kind === "ref-sibling-intersection")).toBe(true);
    expect(unsupportedNew.some(u => u.kind === "schema-allOf-complex")).toBe(true);
  });

  it("counts a source disappearing between enumeration and analysis", async () => {
    const dir = makeDir();
    const path = join(dir, "gone.ts");
    writeFileSync(path, 'fetch("/batch")');
    const walker = await vi.importActual<{
      walkConsumerDirectory: typeof walkConsumerDirectory;
    }>("../src/scanner/walker.js");
    vi.mocked(walkConsumerDirectory).mockImplementationOnce((root, options) => {
      const snapshot = walker.walkConsumerDirectory(root, options);
      rmSync(path);
      return snapshot;
    });
    const { coverage } = scanConsumerDirectory(dir, makeConfig());
    expect(coverage.filesScanned).toBe(0);
    expect(coverage.filesSkipped).toBe(1);
    expect(coverage.skipReasons["unreadable-or-changed-file"]).toBe(1);
  });
});
