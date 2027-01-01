import { readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { SchemaSutureError } from "./errors.js";
import {
  DEFAULT_CONFIG,
  type HttpMethod,
  type SchemaSutureConfig,
  type WrapperPattern
} from "./types.js";

const VALID_METHODS = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "TRACE"
]);

const MAX_CONFIG_BYTES = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBoundedPositiveInt(
  value: unknown,
  fieldName: string,
  min: number,
  max: number
): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Config field "${fieldName}" must be an integer between ${min} and ${max}.`
    );
  }
  return value;
}

function asStringArray(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Config field "${fieldName}" must be an array of strings.`
    );
  }
  return [...value];
}

function parseOptionalIndex(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  return asBoundedPositiveInt(value, fieldName, 0, 10);
}

function parseWrapperPattern(raw: unknown, index: number): WrapperPattern {
  if (!isRecord(raw)) {
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Config field "wrapperPatterns[${index}]" must be an object.`
    );
  }

  const callee = raw["callee"];
  if (typeof callee !== "string" || callee.trim().length === 0) {
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Config field "wrapperPatterns[${index}].callee" must be a non-empty string.`
    );
  }

  let method: HttpMethod | undefined;
  if (raw["method"] !== undefined) {
    if (typeof raw["method"] !== "string") {
      throw new SchemaSutureError(
        "INVALID_CONFIG",
        `Config field "wrapperPatterns[${index}].method" must be an HTTP method string.`
      );
    }
    const upper = raw["method"].toUpperCase() as HttpMethod;
    if (!VALID_METHODS.has(upper)) {
      throw new SchemaSutureError(
        "INVALID_CONFIG",
        `Config field "wrapperPatterns[${index}].method" is not a valid HTTP method: "${raw["method"]}".`
      );
    }
    method = upper;
  }

  const baseUrl = raw["baseUrl"];
  if (baseUrl !== undefined && typeof baseUrl !== "string") {
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Config field "wrapperPatterns[${index}].baseUrl" must be a string.`
    );
  }

  return {
    callee: callee.trim(),
    method,
    methodArgIndex: parseOptionalIndex(
      raw["methodArgIndex"],
      `wrapperPatterns[${index}].methodArgIndex`
    ),
    urlArgIndex: parseOptionalIndex(
      raw["urlArgIndex"],
      `wrapperPatterns[${index}].urlArgIndex`
    ),
    bodyArgIndex: parseOptionalIndex(
      raw["bodyArgIndex"],
      `wrapperPatterns[${index}].bodyArgIndex`
    ),
    optionsArgIndex: parseOptionalIndex(
      raw["optionsArgIndex"],
      `wrapperPatterns[${index}].optionsArgIndex`
    ),
    baseUrl
  };
}

export function loadConfig(configPath?: string): SchemaSutureConfig {
  if (!configPath) {
    return {
      ...DEFAULT_CONFIG,
      wrapperPatterns: [],
      ignorePaths: [],
      baseUrls: []
    };
  }

  const resolved = resolve(configPath);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    throw new SchemaSutureError(
      "CONFIG_NOT_FOUND",
      `Configuration file not found: ${configPath}`
    );
  }

  if (!stats.isFile()) {
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Configuration path is not a file: ${configPath}`
    );
  }
  if (stats.size > MAX_CONFIG_BYTES) {
    throw new SchemaSutureError(
      "CONFIG_TOO_LARGE",
      `Configuration file exceeds maximum allowed size (${MAX_CONFIG_BYTES} bytes).`
    );
  }

  const rawText = readFileSync(resolved, "utf8");
  const ext = extname(resolved).toLowerCase();

  let parsed: unknown;
  try {
    if (ext === ".json") {
      parsed = JSON.parse(rawText) as unknown;
    } else if (ext === ".yaml" || ext === ".yml") {
      parsed = parseYaml(rawText, {
        schema: "core",
        uniqueKeys: true,
        strict: true,
        maxAliasCount: 50
      }) as unknown;
    } else {
      throw new SchemaSutureError(
        "INVALID_CONFIG",
        `Unsupported config extension "${ext}". Use .json, .yaml, or .yml.`
      );
    }
  } catch (error) {
    if (error instanceof SchemaSutureError) {
      throw error;
    }
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Failed to parse config file "${configPath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (parsed === null || parsed === undefined) {
    return {
      ...DEFAULT_CONFIG,
      wrapperPatterns: [],
      ignorePaths: [],
      baseUrls: []
    };
  }

  if (!isRecord(parsed)) {
    throw new SchemaSutureError(
      "INVALID_CONFIG",
      `Configuration file "${configPath}" must contain a top-level object.`
    );
  }

  const config: SchemaSutureConfig = {
    wrapperPatterns: [],
    ignorePaths: [],
    baseUrls: [],
    maxFiles: DEFAULT_CONFIG.maxFiles,
    maxFileSizeBytes: DEFAULT_CONFIG.maxFileSizeBytes,
    maxScanMs: DEFAULT_CONFIG.maxScanMs,
    maxRefDepth: DEFAULT_CONFIG.maxRefDepth,
    maxRefExpansions: DEFAULT_CONFIG.maxRefExpansions
  };

  if (parsed["wrapperPatterns"] !== undefined) {
    if (!Array.isArray(parsed["wrapperPatterns"])) {
      throw new SchemaSutureError(
        "INVALID_CONFIG",
        'Config field "wrapperPatterns" must be an array.'
      );
    }
    config.wrapperPatterns = parsed["wrapperPatterns"].map((item, index) =>
      parseWrapperPattern(item, index)
    );
  }

  if (parsed["ignorePaths"] !== undefined) {
    config.ignorePaths = asStringArray(parsed["ignorePaths"], "ignorePaths");
  }
  if (parsed["baseUrls"] !== undefined) {
    config.baseUrls = asStringArray(parsed["baseUrls"], "baseUrls");
  }
  if (parsed["maxFiles"] !== undefined) {
    config.maxFiles = asBoundedPositiveInt(parsed["maxFiles"], "maxFiles", 1, 50_000);
  }
  if (parsed["maxFileSizeBytes"] !== undefined) {
    config.maxFileSizeBytes = asBoundedPositiveInt(
      parsed["maxFileSizeBytes"],
      "maxFileSizeBytes",
      1024,
      10 * 1024 * 1024
    );
  }
  if (parsed["maxScanMs"] !== undefined) {
    config.maxScanMs = asBoundedPositiveInt(parsed["maxScanMs"], "maxScanMs", 100, 120_000);
  }
  if (parsed["maxRefDepth"] !== undefined) {
    config.maxRefDepth = asBoundedPositiveInt(parsed["maxRefDepth"], "maxRefDepth", 1, 64);
  }
  if (parsed["maxRefExpansions"] !== undefined) {
    config.maxRefExpansions = asBoundedPositiveInt(
      parsed["maxRefExpansions"],
      "maxRefExpansions",
      10,
      100_000
    );
  }

  return config;
}
