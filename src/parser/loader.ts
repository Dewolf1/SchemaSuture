import { readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parseDocument } from "yaml";
import { SchemaSutureError } from "../errors.js";

const MAX_SPEC_SIZE_BYTES = 10 * 1024 * 1024;
const REMOTE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export interface LoadedSpecDocument {
  displayPath: string;
  resolvedPath: string;
  openApiVersion: string;
  raw: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadOpenApiFile(filePath: string): LoadedSpecDocument {
  if ((REMOTE_SCHEME_RE.test(filePath) && !/^[A-Za-z]:[\\/]/.test(filePath)) || filePath.startsWith("//")) {
    throw new SchemaSutureError(
      "REMOTE_SPEC_DISALLOWED",
      `Remote specification URLs are not allowed: "${filePath}".`,
      "Provide a path to a local OpenAPI JSON or YAML file."
    );
  }

  const resolvedPath = resolve(filePath);
  let stats;
  try {
    stats = statSync(resolvedPath);
  } catch {
    throw new SchemaSutureError(
      "SPEC_NOT_FOUND",
      `OpenAPI file not found: "${filePath}".`,
      "Check the path relative to the current working directory."
    );
  }

  if (!stats.isFile()) {
    throw new SchemaSutureError(
      "SPEC_NOT_FILE",
      `OpenAPI path is not a regular file: "${filePath}".`
    );
  }

  if (stats.size === 0) {
    throw new SchemaSutureError(
      "SPEC_EMPTY",
      `OpenAPI file is empty: "${filePath}".`
    );
  }

  if (stats.size > MAX_SPEC_SIZE_BYTES) {
    throw new SchemaSutureError(
      "SPEC_TOO_LARGE",
      `OpenAPI file exceeds the ${MAX_SPEC_SIZE_BYTES}-byte safety limit: "${filePath}".`
    );
  }

  const content = readFileSync(resolvedPath, "utf8");
  const ext = extname(resolvedPath).toLowerCase();

  let parsed: unknown;
  try {
    if (ext === ".json") {
      parsed = JSON.parse(content) as unknown;
    } else if (ext === ".yaml" || ext === ".yml") {
      // First validate with parseDocument to detect YAML errors and duplicate keys
      // using the safe core schema (no JS functions, regexps, or custom unsafe tags).
      const doc = parseDocument(content, {
        schema: "core",
        uniqueKeys: true,
        strict: true
      });
      if (doc.errors.length > 0) {
        const first = doc.errors[0];
        throw new SchemaSutureError(
          "INVALID_YAML",
          `Invalid YAML in "${filePath}": ${first ? first.message : "parse error"}`
        );
      }
      parsed = doc.toJS({ maxAliasCount: 50 }) as unknown;
    } else {
      throw new SchemaSutureError(
        "UNSUPPORTED_EXTENSION",
        `Unsupported OpenAPI file extension "${ext}" for "${filePath}".`,
        "Use a .json, .yaml, or .yml OpenAPI 3.0/3.1 document."
      );
    }
  } catch (error) {
    if (error instanceof SchemaSutureError) {
      throw error;
    }
    throw new SchemaSutureError(
      "MALFORMED_SPEC",
      `Failed to parse OpenAPI file "${filePath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!isRecord(parsed)) {
    throw new SchemaSutureError(
      "INVALID_OPENAPI",
      `OpenAPI file "${filePath}" must contain a top-level object.`
    );
  }

  const openapi = parsed["openapi"];
  if (typeof openapi !== "string") {
    const swagger = parsed["swagger"];
    if (typeof swagger === "string") {
      throw new SchemaSutureError(
        "UNSUPPORTED_SWAGGER_VERSION",
        `Swagger ${swagger} in "${filePath}" is not supported.`,
        "SchemaSuture supports OpenAPI 3.0.x and 3.1.x documents."
      );
    }
    throw new SchemaSutureError(
      "INVALID_OPENAPI",
      `Missing string "openapi" version field in "${filePath}".`,
      'Expected "openapi": "3.0.x" or "3.1.x".'
    );
  }

  if (!/^3\.[01]\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(openapi)) {
    throw new SchemaSutureError(
      "UNSUPPORTED_OPENAPI_VERSION",
      `Unsupported OpenAPI version "${openapi}" in "${filePath}".`,
      "SchemaSuture supports OpenAPI 3.0.x and 3.1.x."
    );
  }

  if (parsed["paths"] !== undefined && !isRecord(parsed["paths"])) {
    throw new SchemaSutureError(
      "INVALID_OPENAPI",
      `Field "paths" in "${filePath}" must be an object.`
    );
  }

  if (parsed["paths"] === undefined && parsed["webhooks"] === undefined) {
    throw new SchemaSutureError(
      "INVALID_OPENAPI",
      `OpenAPI document "${filePath}" is missing "paths".`
    );
  }

  return {
    displayPath: filePath,
    resolvedPath,
    openApiVersion: openapi,
    raw: parsed
  };
}
