import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareSpecs } from "../src/diff/comparator.js";
import { loadOpenApiFile } from "../src/parser/loader.js";
import { normalizeSpec } from "../src/parser/normalizer.js";

const tempDirs: string[] = [];

function diffRaw(oldSpec: Record<string, unknown>, newSpec: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "schemasuture-diff-"));
  tempDirs.push(dir);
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
  return compareSpecs(normOld, normNew);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Direction-aware contract comparator", () => {
  it("classifies request vs response enum, requiredness, and nullability with opposite directions", () => {
    const oldSpec = {
      openapi: "3.0.3",
      info: { title: "Dir", version: "1" },
      paths: {
        "/widgets": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["mode"],
                    properties: {
                      mode: { type: "string", enum: ["fast", "safe"] },
                      label: { type: "string", nullable: false },
                      note: { type: "string", nullable: true },
                      ratio: { type: "integer" }
                    }
                  }
                }
              }
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["id", "state"],
                      properties: {
                        id: { type: "string" },
                        state: { type: "string", enum: ["open", "closed"] },
                        owner: { type: "string", nullable: false },
                        score: { type: "integer" }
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
      info: { title: "Dir", version: "2" },
      paths: {
        "/widgets": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["mode", "tenant"],
                    properties: {
                      mode: { type: "string", enum: ["safe", "turbo"] },
                      tenant: { type: "string" },
                      optionalExtra: { type: "string" },
                      label: { type: ["string", "null"] },
                      note: { type: "string" },
                      ratio: { type: "number" }
                    }
                  }
                }
              }
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["state"],
                      properties: {
                        state: { type: "string", enum: ["open", "archived"] },
                        owner: { type: ["string", "null"] },
                        score: { type: "number" },
                        createdAt: { type: "string" }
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

    const changes = diffRaw(oldSpec, newSpec);
    const find = (dir: string, ruleId: string, fieldPath?: string) =>
      changes.find(
        (c) => c.direction === dir && c.ruleId === ruleId && (!fieldPath || c.fieldPath === fieldPath)
      );

    // Request direction
    expect(find("request", "schema-property-added-required", "tenant")?.severity).toBe("breaking");
    expect(find("request", "schema-property-added-optional", "optionalExtra")?.severity).toBe("compatible");
    expect(find("request", "schema-enum-value-removed", "mode")?.severity).toBe("breaking");
    expect(find("request", "schema-enum-value-added", "mode")?.severity).toBe("compatible");
    expect(find("request", "schema-nullability-changed", "label")?.severity).toBe("compatible");
    expect(find("request", "schema-nullability-changed", "note")?.severity).toBe("breaking");
    expect(find("request", "schema-type-widened", "ratio")?.severity).toBe("compatible");

    // Response direction
    expect(find("response", "schema-property-removed", "id")?.severity).toBe("breaking");
    expect(find("response", "schema-enum-value-removed", "state")?.severity).toBe("compatible");
    expect(find("response", "schema-enum-value-added", "state")?.severity).toBe("potential");
    expect(find("response", "schema-nullability-changed", "owner")?.severity).toBe("breaking");
    expect(find("response", "schema-type-widened", "score")?.severity).toBe("potential");
    expect(find("response", "schema-property-added-optional", "createdAt")?.severity).toBe("compatible");
  });

  it("detects parameter location moves, constraint directionality, and status changes", () => {
    const oldSpec = {
      openapi: "3.0.3",
      info: { title: "Constraints", version: "1" },
      paths: {
        "/items": {
          get: {
            parameters: [
              { name: "apiKey", in: "query", required: true, schema: { type: "string" } },
              { name: "q", in: "query", required: false, schema: { type: "string", minLength: 2, maxLength: 50 } }
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        count: { type: "integer", minimum: 0, maximum: 100 }
                      }
                    }
                  }
                }
              },
              "404": { description: "missing" }
            }
          }
        }
      }
    };

    const newSpec = {
      openapi: "3.0.3",
      info: { title: "Constraints", version: "2" },
      paths: {
        "/items": {
          get: {
            parameters: [
              { name: "apiKey", in: "header", required: true, schema: { type: "string" } },
              { name: "q", in: "query", required: false, schema: { type: "string", minLength: 5, maxLength: 100 } }
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        count: { type: "integer", minimum: 0, maximum: 500 }
                      }
                    }
                  }
                }
              },
              "206": { description: "partial" }
            }
          }
        }
      }
    };

    const changes = diffRaw(oldSpec, newSpec);
    expect(changes.find((c) => c.ruleId === "parameter-location-changed")?.severity).toBe("breaking");
    expect(
      changes.find((c) => c.parameterName === "q" && c.ruleId === "schema-constraint-tightened")?.severity
    ).toBe("breaking");
    expect(
      changes.find((c) => c.parameterName === "q" && c.ruleId === "schema-constraint-relaxed")?.severity
    ).toBe("compatible");
    expect(
      changes.find((c) => c.direction === "response" && c.fieldPath === "count" && c.ruleId === "schema-constraint-relaxed")?.severity
    ).toBe("potential");
    expect(changes.find((c) => c.ruleId === "response-status-removed")?.statusCode).toBe("404");
    expect(changes.find((c) => c.ruleId === "response-status-added")?.statusCode).toBe("206");
  });

  it("reports renamed path hints on removed operations and produces deterministic IDs", () => {
    const oldSpec = {
      openapi: "3.0.3",
      info: { title: "Op", version: "1" },
      paths: {
        "/users/{userId}": {
          get: { operationId: "getUser", responses: { "200": { description: "ok" } } }
        }
      }
    };
    const newSpec = {
      openapi: "3.0.3",
      info: { title: "Op", version: "2" },
      paths: {
        "/users/{id}": {
          get: { operationId: "getUser", responses: { "200": { description: "ok" } } }
        }
      }
    };

    const first = diffRaw(oldSpec, newSpec);
    const second = diffRaw(oldSpec, newSpec);
    expect(first).toEqual(second);

    const removed = first.find((c) => c.ruleId === "operation-removed");
    expect(removed?.severity).toBe("breaking");
    expect(removed?.reason).toContain("Similar path");
  });

  it("classifies regex pattern changes as potential breaking rather than false certainty", () => {
    const oldSpec = {
      openapi: "3.0.3",
      info: { title: "Pattern", version: "1" },
      paths: {
        "/slug": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { code: { type: "string", pattern: "^[a-z]+$" } }
                  }
                }
              }
            },
            responses: { "200": { description: "ok" } }
          }
        }
      }
    };
    const newSpec = {
      openapi: "3.0.3",
      info: { title: "Pattern", version: "2" },
      paths: {
        "/slug": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { code: { type: "string", pattern: "^[a-z0-9-]+$" } }
                  }
                }
              }
            },
            responses: { "200": { description: "ok" } }
          }
        }
      }
    };

    const changes = diffRaw(oldSpec, newSpec);
    const pat = changes.find((c) => c.ruleId === "schema-pattern-changed");
    expect(pat?.severity).toBe("potential");
  });
});
