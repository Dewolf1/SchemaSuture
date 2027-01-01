import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AnalysisReport, ChangeRecord } from "../types.js";

const SARIF_SCHEMA =
  "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json";

function artifactUri(path: string): string {
  return isAbsolute(path) ? pathToFileURL(path).href : path.split(/[\\/]/).map(encodeURIComponent).join("/");
}

const BASELINE_POINTER_RULES = new Set(["operation-removed", "parameter-removed", "request-body-removed",
  "request-media-type-removed", "response-media-type-removed", "response-status-removed",
  "response-header-removed", "schema-property-removed"]);

function toSarifLevel(severity: ChangeRecord["severity"]): "error" | "warning" | "note" {
  switch (severity) {
    case "breaking":
      return "error";
    case "potential":
      return "warning";
    case "compatible":
      return "note";
  }
}

export interface SarifLog {
  $schema: string;
  version: "2.1.0";
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
        rules: Array<{
          id: string;
          shortDescription: { text: string };
          fullDescription: { text: string };
          defaultConfiguration: { level: "error" | "warning" | "note" };
        }>;
      };
    };
    results: Array<{
      ruleId: string;
      level: "error" | "warning" | "note";
      message: { text: string };
      locations: Array<{
        physicalLocation: {
          artifactLocation: { uri: string };
          region?: {
            startLine: number;
            startColumn: number;
            snippet?: { text: string };
          };
        };
      }>;
      properties: Record<string, unknown>;
    }>;
    properties: Record<string, unknown>;
  }>;
}

export function buildSarifLog(report: AnalysisReport): SarifLog {
  // Emit breaking and potential findings as SARIF results (compatible changes stay in run properties).
  const actionable = report.changes.filter((c) => c.severity !== "compatible");

  const rulesMap = new Map<
    string,
    {
      id: string;
      shortDescription: { text: string };
      fullDescription: { text: string };
      defaultConfiguration: { level: "error" | "warning" | "note" };
    }
  >();

  const results: SarifLog["runs"][number]["results"] = [];

  for (const change of actionable) {
    if (!rulesMap.has(change.ruleId)) {
      rulesMap.set(change.ruleId, {
        id: change.ruleId,
        shortDescription: { text: change.ruleId },
        fullDescription: { text: change.reason },
        defaultConfiguration: { level: toSarifLevel(change.severity) }
      });
    }

    const level = toSarifLevel(change.severity);

    if (change.impacts.length > 0) {
      for (const imp of change.impacts) {
        results.push({
          ruleId: change.ruleId,
          level,
          message: {
            text: `[${change.id}] ${change.method} ${change.path}: ${change.summary}. Evidence (${imp.confidence}): ${imp.why}`
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: artifactUri(join(report.inputs.consumer ?? "", imp.file)) },
                region: {
                  startLine: imp.line,
                  startColumn: imp.column,
                  snippet: { text: imp.snippet }
                }
              }
            }
          ],
          properties: {
            changeId: change.id,
            severity: change.severity,
            method: change.method,
            path: change.path,
            pointer: change.pointer,
            direction: change.direction,
            confidence: imp.confidence,
            matchKind: imp.matchKind
          }
        });
      }
    } else {
      results.push({
        ruleId: change.ruleId,
        level,
        message: {
          text: `[${change.id}] ${change.method} ${change.path}: ${change.summary}. ${change.reason}`
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: artifactUri(BASELINE_POINTER_RULES.has(change.ruleId) ? report.inputs.baseline : report.inputs.proposed) }
            }
          }
        ],
        properties: {
          changeId: change.id,
          severity: change.severity,
          method: change.method,
          path: change.path,
          pointer: change.pointer,
          direction: change.direction
        }
      });
    }
  }

  const rules = [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  return {
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: report.tool.name,
            version: report.tool.version,
            informationUri: "https://github.com/schemasuture/schema-suture",
            rules
          }
        },
        results,
        properties: {
          schemaVersion: report.schemaVersion,
          summary: report.summary,
          unsupportedConstructs: report.unsupported.length,
          coverage: {
            filesScanned: report.coverage.filesScanned,
            filesSkipped: report.coverage.filesSkipped,
            resolvedCallsFound: report.coverage.resolvedCallsFound,
            dynamicCallsFound: report.coverage.dynamicCallsFound
          }
        }
      }
    ]
  };
}

export function formatSarifReport(report: AnalysisReport): string {
  return JSON.stringify(buildSarifLog(report), null, 2) + "\n";
}
