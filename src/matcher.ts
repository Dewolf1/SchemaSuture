import { normalizePathTemplate } from "./parser/normalizer.js";
import type { ScannedCall } from "./scanner/astScanner.js";
import type { ChangeRecord, Confidence, ImpactRecord } from "./types.js";

const CONFIDENCE_RANK: Record<Confidence, number> = {
  confirmed: 0,
  probable: 1,
  unresolved: 2
};

function fieldMatchesRead(readPath: string, targetFieldPath: string): boolean {
  if (readPath === targetFieldPath) {
    return true;
  }
  if (readPath.startsWith(`${targetFieldPath}.`)) {
    return true;
  }
  return false;
}

function dedupeAndSort(impacts: ImpactRecord[]): ImpactRecord[] {
  const seen = new Set<string>();
  const unique: ImpactRecord[] = [];
  for (const imp of impacts) {
    const key = `${imp.file}:${imp.line}:${imp.column}:${imp.confidence}:${imp.fieldPath ?? ""}:${imp.matchKind}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(imp);
    }
  }
  unique.sort((a, b) => {
    const byConf = CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence];
    if (byConf !== 0) return byConf;
    const byFile = a.file.localeCompare(b.file);
    if (byFile !== 0) return byFile;
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });
  return unique;
}

function matchCallToChange(change: ChangeRecord, call: ScannedCall): ImpactRecord[] {
  const results: ImpactRecord[] = [];

  // 1. Operation-level changes
  if (change.ruleId === "operation-removed") {
    results.push({
      file: call.file,
      line: call.line,
      column: call.column,
      snippet: call.snippet,
      matchKind: call.matchKind,
      confidence: "confirmed",
      why: `Direct ${call.matchKind} call matches removed operation ${change.method} ${change.path}.`
    });
    return results;
  }

  // 2. Request parameter changes
  if (change.direction === "request" && change.parameterName && change.parameterIn) {
    const pName = change.parameterName;
    const effectiveIn =
      change.ruleId === "parameter-location-changed" &&
      (change.oldValue === "query" ||
        change.oldValue === "path" ||
        change.oldValue === "header" ||
        change.oldValue === "cookie")
        ? change.oldValue
        : change.parameterIn;
    if (effectiveIn === "path") {
      results.push({
        file: call.file,
        line: call.line,
        column: call.column,
        snippet: call.snippet,
        matchKind: call.matchKind,
        confidence: "confirmed",
        why: `Matched call supplies path parameter "${pName}" in ${call.rawUrl}.`
      });
      return results;
    }

    if (effectiveIn === "query") {
      const hasParam = call.queryParamKeys.includes(pName);
      if (
        change.ruleId === "parameter-added-required" ||
        change.ruleId === "parameter-became-required"
      ) {
        if (!hasParam && call.queryParamsLiteralKnown) {
          results.push({
            file: call.file,
            line: call.line,
            column: call.column,
            snippet: call.snippet,
            matchKind: call.matchKind,
            confidence: "confirmed",
            why: `Matched call does not pass newly required query parameter "${pName}".`
          });
        } else if (!hasParam) {
          results.push({
            file: call.file,
            line: call.line,
            column: call.column,
            snippet: call.snippet,
            matchKind: call.matchKind,
            confidence: "probable",
            why: `Matched call uses dynamic query parameters; verify that required parameter "${pName}" is supplied.`
          });
        }
        return results;
      }

      if (hasParam) {
        results.push({
          file: call.file,
          line: call.line,
          column: call.column,
          snippet: call.snippet,
          matchKind: call.matchKind,
          confidence: "confirmed",
          why:
            change.ruleId === "parameter-location-changed"
              ? `Matched call still sends parameter "${pName}" in query (moved to ${change.parameterIn}).`
              : `Matched call explicitly sends query parameter "${pName}".`
        });
      } else if (change.severity !== "compatible") {
        results.push({
          file: call.file,
          line: call.line,
          column: call.column,
          snippet: call.snippet,
          matchKind: call.matchKind,
          confidence: "probable",
          why: `Matched call targets ${change.method} ${change.path}; confirm whether "${pName}" is passed dynamically.`
        });
      }
      return results;
    }

    if (effectiveIn === "header") {
      const hasHeader = call.headerKeys.includes(pName.toLowerCase());
      if (hasHeader) {
        results.push({
          file: call.file,
          line: call.line,
          column: call.column,
          snippet: call.snippet,
          matchKind: call.matchKind,
          confidence: "confirmed",
          why:
            change.ruleId === "parameter-location-changed"
              ? `Matched call still sets header "${pName}" (moved to ${change.parameterIn}).`
              : `Matched call explicitly sets header "${pName}".`
        });
      } else if (
        change.ruleId === "parameter-added-required" ||
        change.ruleId === "parameter-became-required"
      ) {
        results.push({
          file: call.file,
          line: call.line,
          column: call.column,
          snippet: call.snippet,
          matchKind: call.matchKind,
          confidence: "probable",
          why: `Matched call does not explicitly set newly required header "${pName}" (it may be injected by middleware/interceptor).`
        });
      }
      return results;
    }
  }

  // 3. Request body requiredness changes
  if (
    change.ruleId === "request-body-added-required" ||
    change.ruleId === "request-body-became-required"
  ) {
    if (!call.hasRequestBody) {
      results.push({
        file: call.file,
        line: call.line,
        column: call.column,
        snippet: call.snippet,
        matchKind: call.matchKind,
        confidence: "confirmed",
        why: `Matched call invokes ${change.method} ${change.path} without a request body.`
      });
    }
    return results;
  }

  // 4. Request field changes
  if (change.direction === "request" && change.fieldPath) {
    const field = change.fieldPath;
    const lastDot = field.lastIndexOf(".");
    const parent = lastDot >= 0 ? field.slice(0, lastDot) : undefined;
    const parentEvidence = call.requestBodyKeys.find(k => k.key === parent);
    const keysKnown = parent ? parentEvidence?.literalObject === true : call.requestBodyInline;
    const matchedKey = call.requestBodyKeys.find((k) => k.key === field);

    if (
      change.ruleId === "schema-property-added-required" ||
      change.ruleId === "schema-property-became-required"
    ) {
      if (keysKnown && !matchedKey) {
        results.push({
          file: call.file,
          line: call.line,
          column: call.column,
          snippet: call.snippet,
          matchKind: call.matchKind,
          confidence: "confirmed",
          fieldPath: change.fieldPath,
          why: `Inline request body omits required field "${field}".`
        });
      } else if (!keysKnown && !matchedKey && call.hasRequestBody && (!parent || parentEvidence || !call.requestBodyInline)) {
        results.push({
          file: call.file,
          line: call.line,
          column: call.column,
          snippet: call.snippet,
          matchKind: call.matchKind,
          confidence: "probable",
          fieldPath: change.fieldPath,
          why: `Request body is passed as a non-inline expression; verify it includes required field "${field}".`
        });
      } else if (!call.hasRequestBody) {
        results.push({
          file: call.file,
          line: call.line,
          column: call.column,
          snippet: call.snippet,
          matchKind: call.matchKind,
          confidence: "probable",
          fieldPath: change.fieldPath,
          why: `Matched call does not show an inline body supplying required field "${field}".`
        });
      }
      return results;
    }

    if (matchedKey) {
      const oldValues: unknown[] | undefined =
        change.ruleId === "schema-enum-value-removed" && Array.isArray(change.oldValue)
          ? change.oldValue
          : undefined;
      const newValues: unknown[] | undefined =
        change.ruleId === "schema-enum-value-removed" && Array.isArray(change.newValue)
          ? change.newValue
          : undefined;
      const enumRemoval = oldValues !== undefined && newValues !== undefined;
      if (
        enumRemoval &&
        matchedKey.literalValue !== undefined &&
        (!oldValues.includes(matchedKey.literalValue) ||
          newValues.includes(matchedKey.literalValue))
      ) {
        return [];
      }
      const unknownValue =
        enumRemoval && (matchedKey.literalValue === undefined || !call.requestBodyInline);
      results.push({
        file: call.file,
        line: matchedKey.line,
        column: matchedKey.column,
        snippet: matchedKey.snippet,
        matchKind: call.matchKind,
        confidence: unknownValue ? "probable" : "confirmed",
        fieldPath: change.fieldPath,
        why: unknownValue ? `Check whether "${field}" contains a removed enum value.` : `Inline request payload sets field "${field}" on ${change.method} ${change.path}.`
      });
    } else if (!call.requestBodyInline && change.severity !== "compatible") {
      results.push({
        file: call.file,
        line: call.line,
        column: call.column,
        snippet: call.snippet,
        matchKind: call.matchKind,
        confidence: "probable",
        fieldPath: change.fieldPath,
        why: `Matched call sends a non-inline payload to ${change.method} ${change.path}; check whether "${field}" is affected.`
      });
    }
    return results;
  }

  // 5. Response field changes
  if (change.direction === "response" && change.fieldPath) {
    const fieldReads = call.responseReads.filter((r) =>
      fieldMatchesRead(r.fieldPath, change.fieldPath!)
    );
    if (fieldReads.length > 0) {
      for (const read of fieldReads) {
        results.push({
          file: call.file,
          line: read.line,
          column: read.column,
          snippet: read.snippet,
          matchKind: call.matchKind,
          confidence: "confirmed",
          fieldPath: change.fieldPath,
          why: `Reads response field "${read.fieldPath}" from matched ${call.matchKind} call to ${change.method} ${change.path}.`
        });
      }
    } else if (change.severity !== "compatible") {
      results.push({
        file: call.file,
        line: call.line,
        column: call.column,
        snippet: call.snippet,
        matchKind: call.matchKind,
        confidence: "probable",
        fieldPath: change.fieldPath,
        why: `Calls ${change.method} ${change.path}, though no direct local read of "${change.fieldPath}" was found in this scope.`
      });
    }
    return results;
  }

  // 6. Response status changes & other operation/schema changes
  if (change.ruleId === "response-status-removed" || change.ruleId === "response-status-added") {
    results.push({
      file: call.file,
      line: call.line,
      column: call.column,
      snippet: call.snippet,
      matchKind: call.matchKind,
      confidence: call.checksResponseStatus ? "confirmed" : "probable",
      why: call.checksResponseStatus
        ? `Matched call explicitly inspects response.status on ${change.method} ${change.path}.`
        : `Matched call invokes ${change.method} ${change.path} where HTTP ${change.statusCode ?? "status"} changed.`
    });
    return results;
  }

  if (change.severity !== "compatible") {
    results.push({
      file: call.file,
      line: call.line,
      column: call.column,
      snippet: call.snippet,
      matchKind: call.matchKind,
      confidence: "probable",
      why: `Matched ${call.matchKind} call to ${change.method} ${change.path}.`
    });
  }

  return results;
}

export function attachConsumerImpacts(
  changes: ChangeRecord[],
  calls: ScannedCall[],
  baselinePaths: string[] = changes.map(c => c.path)
): ChangeRecord[] {
  // Index calls by method + normalizedPath for fast deterministic matching.
  const index = new Map<string, ScannedCall[]>();
  const paths = new Set(baselinePaths.map(normalizePathTemplate));
  const templates = [...paths].filter(path => path.includes("{}")).map(path => ({ path, segments: path.split("/") }));
  for (const call of calls) {
    let route = call.normalizedPath;
    if (!paths.has(route)) {
      const segments = route.split("/");
      const candidates = templates.filter(t => t.segments.length === segments.length &&
        t.segments.every((part, i) => part === segments[i] || (part === "{}" && Boolean(segments[i]))));
      if (candidates.length !== 1) continue;
      route = candidates[0]!.path;
    }
    const key = `${call.method} ${route}`;
    const list = index.get(key) ?? [];
    list.push(call);
    index.set(key, list);
  }

  return changes.map((change) => {
    if (change.method === "*" || change.severity === "compatible") {
      return { ...change, impacts: [] };
    }
    const normalizedPath = normalizePathTemplate(change.path);
    const matchingCalls = index.get(`${change.method} ${normalizedPath}`) ?? [];
    const impacts: ImpactRecord[] = [];
    for (const call of matchingCalls) {
      impacts.push(...matchCallToChange(change, call));
    }
    return {
      ...change,
      impacts: dedupeAndSort(impacts)
    };
  });
}
