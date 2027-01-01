export type Severity = "breaking" | "potential" | "compatible";

export type Direction = "request" | "response" | "operation";

export type Confidence = "confirmed" | "probable" | "unresolved";

export type OutputFormat = "text" | "json" | "markdown" | "sarif";

export type FailOnThreshold = "breaking" | "potential" | "none";

export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS"
  | "TRACE";

export const REPORT_SCHEMA_VERSION = "1.0.0";
export const TOOL_NAME = "schema-suture";
export const TOOL_VERSION = "0.1.0";

export interface WrapperPattern {
  /** Member expression or function identifier to match, e.g. "apiClient.request" or "http.get". */
  callee: string;
  /** Fixed HTTP method when callee encodes the method (e.g. "GET" for "http.get"). */
  method?: HttpMethod | undefined;
  /** 0-based argument index containing HTTP method string (e.g. for wrapper(method, url, body)). */
  methodArgIndex?: number | undefined;
  /** 0-based argument index containing the URL string or template literal. */
  urlArgIndex?: number | undefined;
  /** 0-based argument index containing a request body object literal. */
  bodyArgIndex?: number | undefined;
  /** 0-based argument index containing an options object with { method, url, data, body, params }. */
  optionsArgIndex?: number | undefined;
  /** Optional base URL prefix prepended by this wrapper. */
  baseUrl?: string | undefined;
}

export interface SchemaSutureConfig {
  /** Wrapper call patterns to recognize in consumer TypeScript files. */
  wrapperPatterns: WrapperPattern[];
  /** Glob-like relative path prefixes or folder names to ignore when scanning. */
  ignorePaths: string[];
  /** Base URLs or origin prefixes stripped from consumer request URLs during path matching. */
  baseUrls: string[];
  /** Maximum number of TypeScript files to scan. */
  maxFiles: number;
  /** Maximum file size in bytes for consumer files. */
  maxFileSizeBytes: number;
  /** Maximum wall-clock scan time in milliseconds. */
  maxScanMs: number;
  /** Maximum $ref resolution depth for OpenAPI parsing. */
  maxRefDepth: number;
  /** Maximum total $ref expansions per OpenAPI document. */
  maxRefExpansions: number;
}

export const DEFAULT_CONFIG: SchemaSutureConfig = {
  wrapperPatterns: [],
  ignorePaths: [],
  baseUrls: [],
  maxFiles: 1000,
  maxFileSizeBytes: 512 * 1024,
  maxScanMs: 15_000,
  maxRefDepth: 16,
  maxRefExpansions: 1000
};

export interface ImpactRecord {
  file: string;
  line: number;
  column: number;
  snippet: string;
  matchKind:
    | "fetch"
    | "axios"
    | "wrapper"
    | "dynamic-url";
  confidence: Confidence;
  why: string;
  fieldPath?: string | undefined;
  unresolvedReason?: string | undefined;
}

export interface ChangeRecord {
  /** Deterministic identifier derived from rule, method, path, direction, and pointer. */
  id: string;
  ruleId: string;
  severity: Severity;
  method: HttpMethod | "*";
  path: string;
  operationId?: string | undefined;
  /** JSON Pointer into the OpenAPI document (e.g. "/paths/~1users/get/responses/200"). */
  pointer: string;
  direction: Direction;
  /** Optional parameter/header/body/schema location description. */
  location?: string | undefined;
  /** Affected field path relative to request/response root (e.g. "fullName" or "items[].status"). */
  fieldPath?: string | undefined;
  /** Parameter name when the change targets a query/path/header/cookie parameter. */
  parameterName?: string | undefined;
  /** Parameter location when the change targets a parameter. */
  parameterIn?: "query" | "path" | "header" | "cookie" | undefined;
  /** Response status code when the change targets a response. */
  statusCode?: string | undefined;
  oldValue?: unknown;
  newValue?: unknown;
  summary: string;
  reason: string;
  impacts: ImpactRecord[];
}

export interface UnsupportedRecord {
  kind: string;
  source: "baseline" | "proposed" | "both";
  pointer: string;
  message: string;
  severity: "warning";
}

export interface UnresolvedCallRecord {
  file: string;
  line: number;
  column: number;
  snippet: string;
  matchKind: "fetch" | "axios" | "wrapper";
  method: HttpMethod | "UNKNOWN";
  reason: string;
}

export interface ScanCoverage {
  consumerDir?: string | undefined;
  filesScanned: number;
  filesSkipped: number;
  skipReasons: Record<string, number>;
  callsFound: number;
  resolvedCallsFound: number;
  dynamicCallsFound: number;
  wrapperCallsFound: number;
  unresolvedCalls: UnresolvedCallRecord[];
  truncated: boolean;
  truncationReason?: string | undefined;
  limits: {
    maxFiles: number;
    maxFileSizeBytes: number;
    maxScanMs: number;
  };
  limitations: string[];
}

export interface ReportSummary {
  totalChanges: number;
  breaking: number;
  potential: number;
  compatible: number;
  impactedChanges: number;
  totalImpacts: number;
  confirmedImpacts: number;
  probableImpacts: number;
  unresolvedCalls: number;
  unsupportedConstructs: number;
  thresholdBreached: boolean;
  failOn: FailOnThreshold;
  exitCode: 0 | 1 | 2;
}

export interface AnalysisReport {
  schemaVersion: string;
  tool: {
    name: string;
    version: string;
  };
  inputs: {
    baseline: string;
    proposed: string;
    consumer?: string | undefined;
    config?: string | undefined;
    baselineOpenApiVersion: string;
    proposedOpenApiVersion: string;
  };
  summary: ReportSummary;
  changes: ChangeRecord[];
  unsupported: UnsupportedRecord[];
  coverage: ScanCoverage;
}
