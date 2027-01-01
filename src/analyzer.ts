import { loadConfig } from "./config.js";
import { compareSpecs } from "./diff/comparator.js";
import { attachConsumerImpacts } from "./matcher.js";
import { loadOpenApiFile } from "./parser/loader.js";
import { normalizeSpec } from "./parser/normalizer.js";
import { scanConsumerDirectory } from "./scanner/astScanner.js";
import {
  REPORT_SCHEMA_VERSION,
  TOOL_NAME,
  TOOL_VERSION,
  type AnalysisReport,
  type FailOnThreshold,
  type ReportSummary,
  type UnsupportedRecord
} from "./types.js";

export interface AnalyzeOptions {
  baselinePath: string;
  proposedPath: string;
  consumerDir?: string | undefined;
  configPath?: string | undefined;
  failOn?: FailOnThreshold | undefined;
}

function mergeUnsupported(
  baseline: UnsupportedRecord[],
  proposed: UnsupportedRecord[]
): UnsupportedRecord[] {
  const byKey = new Map<string, UnsupportedRecord>();
  for (const item of baseline) {
    const key = `${item.kind}:${item.pointer}:${item.message}`;
    byKey.set(key, item);
  }
  for (const item of proposed) {
    const key = `${item.kind}:${item.pointer}:${item.message}`;
    const existing = byKey.get(key);
    if (existing) {
      byKey.set(key, { ...existing, source: "both" });
    } else {
      byKey.set(key, item);
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const byPtr = a.pointer.localeCompare(b.pointer);
    if (byPtr !== 0) return byPtr;
    return a.kind.localeCompare(b.kind);
  });
}

function shouldBreachThreshold(
  failOn: FailOnThreshold,
  breaking: number,
  potential: number
): boolean {
  if (failOn === "none") {
    return false;
  }
  if (failOn === "potential") {
    return breaking > 0 || potential > 0;
  }
  return breaking > 0;
}

export function analyzeCompatibility(options: AnalyzeOptions): AnalysisReport {
  const failOn: FailOnThreshold = options.failOn ?? "breaking";
  const config = loadConfig(options.configPath);

  const baselineDoc = loadOpenApiFile(options.baselinePath);
  const proposedDoc = loadOpenApiFile(options.proposedPath);

  const baselineSpec = normalizeSpec(baselineDoc, "baseline", {
    maxRefDepth: config.maxRefDepth,
    maxRefExpansions: config.maxRefExpansions
  });
  const proposedSpec = normalizeSpec(proposedDoc, "proposed", {
    maxRefDepth: config.maxRefDepth,
    maxRefExpansions: config.maxRefExpansions
  });

  const rawChanges = compareSpecs(baselineSpec, proposedSpec);
  const scanResult = scanConsumerDirectory(options.consumerDir, config);
  const changes = attachConsumerImpacts(rawChanges, scanResult.calls, Object.values(baselineSpec.operations).map(op => op.path));
  const unsupported = mergeUnsupported(baselineSpec.unsupported, proposedSpec.unsupported);

  let breaking = 0;
  let potential = 0;
  let compatible = 0;
  let impactedChanges = 0;
  let totalImpacts = 0;
  let confirmedImpacts = 0;
  let probableImpacts = 0;

  for (const change of changes) {
    if (change.severity === "breaking") breaking += 1;
    else if (change.severity === "potential") potential += 1;
    else compatible += 1;

    if (change.impacts.length > 0) {
      impactedChanges += 1;
      totalImpacts += change.impacts.length;
      for (const imp of change.impacts) {
        if (imp.confidence === "confirmed") confirmedImpacts += 1;
        else if (imp.confidence === "probable") probableImpacts += 1;
      }
    }
  }

  const thresholdBreached = shouldBreachThreshold(failOn, breaking, potential);

  const summary: ReportSummary = {
    totalChanges: changes.length,
    breaking,
    potential,
    compatible,
    impactedChanges,
    totalImpacts,
    confirmedImpacts,
    probableImpacts,
    unresolvedCalls: scanResult.coverage.unresolvedCalls.length,
    unsupportedConstructs: unsupported.length,
    thresholdBreached,
    failOn,
    exitCode: thresholdBreached ? 1 : 0
  };

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: {
      name: TOOL_NAME,
      version: TOOL_VERSION
    },
    inputs: {
      baseline: options.baselinePath,
      proposed: options.proposedPath,
      consumer: options.consumerDir,
      config: options.configPath,
      baselineOpenApiVersion: baselineSpec.openApiVersion,
      proposedOpenApiVersion: proposedSpec.openApiVersion
    },
    summary,
    changes,
    unsupported,
    coverage: scanResult.coverage
  };
}
