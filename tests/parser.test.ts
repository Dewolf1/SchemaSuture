import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SchemaSutureError } from "../src/errors.js";
import { loadOpenApiFile } from "../src/parser/loader.js";
import { normalizeSpec } from "../src/parser/normalizer.js";

const tempDirs: string[] = [];

function createTempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "schemasuture-parser-"));
  tempDirs.push(dir);
  const fullPath = join(dir, name);
  writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OpenAPI loader & ref resolver", () => {
  it("loads valid OpenAPI 3.0 YAML and resolves local $refs", () => {
    const file = createTempFile(
      "spec.yaml",
      `
openapi: 3.0.3
info:
  title: Test
  version: "1.0"
paths:
  /items/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema:
          type: string
    get:
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Item"
components:
  schemas:
    Item:
      type: object
      required: [id]
      properties:
        id:
          type: string
        label:
          type: string
          nullable: true
`
    );

    const doc = loadOpenApiFile(file);
    const norm = normalizeSpec(doc, "baseline", { maxRefDepth: 16, maxRefExpansions: 100 });
    const op = norm.operations["GET /items/{id}"];
    expect(op).toBeDefined();
    expect(op?.normalizedPath).toBe("/items/{}");
    expect(op?.parameters).toHaveLength(1);
    const schema = op?.responses["200"]?.content["application/json"]?.schema;
    expect(schema?.properties["label"]?.nullable).toBe(true);
    expect(norm.unsupported).toHaveLength(0);
  });

  it("normalizes OpenAPI 3.1 type array nullability and simple allOf merges", () => {
    const file = createTempFile(
      "spec31.json",
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "Test31", version: "1.0" },
        paths: {
          "/users": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: {
                        allOf: [
                          {
                            type: "object",
                            required: ["id"],
                            properties: { id: { type: "string" } }
                          },
                          {
                            type: "object",
                            properties: { email: { type: ["string", "null"] } }
                          }
                        ]
                      }
                    }
                  }
                }
              }
            }
          }
        }
      })
    );

    const norm = normalizeSpec(loadOpenApiFile(file), "proposed", {
      maxRefDepth: 16,
      maxRefExpansions: 100
    });
    const schema = norm.operations["GET /users"]?.responses["200"]?.content["application/json"]?.schema;
    expect(schema?.required).toEqual(["id"]);
    expect(schema?.properties["email"]?.types).toEqual(["string"]);
    expect(schema?.properties["email"]?.nullable).toBe(true);
  });

  it("bounds cyclic $refs and reports them as unsupported instead of crashing", () => {
    const file = createTempFile(
      "cycle.json",
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Cycle", version: "1.0" },
        paths: {
          "/tree": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/Node" }
                    }
                  }
                }
              }
            }
          }
        },
        components: {
          schemas: {
            Node: {
              type: "object",
              properties: {
                value: { type: "string" },
                next: { $ref: "#/components/schemas/Node" }
              }
            }
          }
        }
      })
    );

    const norm = normalizeSpec(loadOpenApiFile(file), "baseline", {
      maxRefDepth: 16,
      maxRefExpansions: 100
    });
    expect(norm.unsupported.some((u) => u.kind === "cyclic-ref")).toBe(true);
    const nodeSchema = norm.operations["GET /tree"]?.responses["200"]?.content["application/json"]?.schema;
    expect(nodeSchema?.properties["value"]?.types).toEqual(["string"]);
  });

  it("never fetches external/remote $refs and flags them as unsupported", () => {
    const file = createTempFile(
      "remote-ref.json",
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "RemoteRef", version: "1.0" },
        paths: {
          "/ext": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { $ref: "https://evil.example.com/schema.json#/Foo" }
                    }
                  }
                }
              }
            }
          }
        }
      })
    );

    const norm = normalizeSpec(loadOpenApiFile(file), "proposed", {
      maxRefDepth: 16,
      maxRefExpansions: 100
    });
    expect(norm.unsupported.some((u) => u.kind === "external-ref")).toBe(true);
  });

  it("flags unsupported constructs (oneOf, anyOf, webhooks, callbacks, non-JSON media)", () => {
    const file = createTempFile(
      "unsupported.yaml",
      `
openapi: 3.1.0
info:
  title: Unsupported
  version: "1.0"
webhooks:
  orderUpdated:
    post:
      responses:
        "200":
          description: ok
paths:
  /pay:
    post:
      callbacks:
        onDone:
          "{$request.body#/callbackUrl}":
            post:
              responses:
                "200":
                  description: ack
      requestBody:
        content:
          application/xml:
            schema:
              type: string
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                oneOf:
                  - type: string
                  - type: integer
`
    );

    const norm = normalizeSpec(loadOpenApiFile(file), "proposed", {
      maxRefDepth: 16,
      maxRefExpansions: 100
    });
    const kinds = new Set(norm.unsupported.map((u) => u.kind));
    expect(kinds.has("webhooks")).toBe(true);
    expect(kinds.has("callbacks")).toBe(true);
    expect(kinds.has("non-json-media-type")).toBe(true);
    expect(kinds.has("schema-oneOf")).toBe(true);
  });

  it("rejects missing local $ref with actionable error and exitCode 2", () => {
    const file = createTempFile(
      "missing-ref.json",
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Missing", version: "1.0" },
        paths: {
          "/broken": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/DoesNotExist" }
                    }
                  }
                }
              }
            }
          }
        }
      })
    );

    expect(() =>
      normalizeSpec(loadOpenApiFile(file), "baseline", { maxRefDepth: 16, maxRefExpansions: 100 })
    ).toThrow(SchemaSutureError);
  });

  it("rejects remote spec URLs, Swagger 2.0, duplicate YAML keys, and malformed JSON", () => {
    expect(() => loadOpenApiFile("https://example.com/openapi.yaml")).toThrow(SchemaSutureError);

    const swagger = createTempFile(
      "swagger.json",
      JSON.stringify({ swagger: "2.0", info: { title: "Old", version: "1" }, paths: {} })
    );
    expect(() => loadOpenApiFile(swagger)).toThrow(SchemaSutureError);

    const dupYaml = createTempFile(
      "dup.yaml",
      `
openapi: 3.0.3
paths:
  /a:
    get:
      responses:
        "200":
          description: one
  /a:
    post:
      responses:
        "200":
          description: two
`
    );
    expect(() => loadOpenApiFile(dupYaml)).toThrow(SchemaSutureError);

    const badJson = createTempFile("bad.json", "{ not valid json");
    expect(() => loadOpenApiFile(badJson)).toThrow(SchemaSutureError);
  });

  it("rejects self-referential root $ref '#'", () => {
    const file = createTempFile(
      "self-root.json",
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Self", version: "1.0" },
        paths: {
          "/a": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: { "application/json": { schema: { $ref: "#" } } }
                }
              }
            }
          }
        }
      })
    );

    expect(() =>
      normalizeSpec(loadOpenApiFile(file), "baseline", { maxRefDepth: 16, maxRefExpansions: 100 })
    ).toThrow(SchemaSutureError);
  });
});
