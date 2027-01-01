import type { AnalysisReport, ChangeRecord } from "../types.js";

function severityTag(severity: ChangeRecord["severity"]): string {
  switch (severity) {
    case "breaking":
      return "[BREAKING]";
    case "potential":
      return "[POTENTIAL]";
    case "compatible":
      return "[COMPATIBLE]";
  }
}

export function formatTextReport(
  report: AnalysisReport,
  options: { includeCompatible?: boolean } = {}
): string {
  const includeCompatible = options.includeCompatible ?? false;
  const lines: string[] = [];

  lines.push(`SchemaSuture v${report.tool.version} — API Compatibility & Consumer Impact Report`);
  lines.push(`Baseline: ${report.inputs.baseline} (OpenAPI ${report.inputs.baselineOpenApiVersion})`);
  lines.push(`Proposed: ${report.inputs.proposed} (OpenAPI ${report.inputs.proposedOpenApiVersion})`);
  if (report.inputs.consumer) {
    lines.push(`Consumer: ${report.inputs.consumer}`);
  }
  lines.push("");

  const s = report.summary;
  lines.push(
    `Summary: ${s.breaking} breaking, ${s.potential} potential, ${s.compatible} compatible` +
      (report.inputs.consumer
        ? ` | ${s.totalImpacts} impact(s) (${s.confirmedImpacts} confirmed, ${s.probableImpacts} probable) across ${s.impactedChanges} change(s)`
        : "")
  );
  lines.push(
    `Gate (--fail-on ${s.failOn}): ${s.thresholdBreached ? "FAIL" : "PASS"} (exit code ${s.exitCode})`
  );

  const visibleChanges = includeCompatible
    ? report.changes
    : report.changes.filter((c) => c.severity !== "compatible");

  if (visibleChanges.length === 0) {
    lines.push("");
    lines.push("No breaking or potential compatibility issues detected.");
  } else {
    lines.push("");
    lines.push("Changes:");
    for (const change of visibleChanges) {
      lines.push(
        `  ${severityTag(change.severity)} ${change.id} ${change.method} ${change.path} (${change.direction})`
      );
      lines.push(`    ${change.summary}`);
      lines.push(`    Reason: ${change.reason}`);
      lines.push(`    Pointer: ${change.pointer} [rule: ${change.ruleId}]`);
      if (change.impacts.length > 0) {
        lines.push(`    Impacts (${change.impacts.length}):`);
        for (const imp of change.impacts) {
          lines.push(
            `      - [${imp.confidence.toUpperCase()}] ${imp.file}:${imp.line}:${imp.column} (${imp.matchKind})`
          );
          lines.push(`        ${imp.snippet}`);
          lines.push(`        Why: ${imp.why}`);
        }
      } else if (report.inputs.consumer && change.severity !== "compatible") {
        lines.push("    Impacts: none matched syntactically in scanned consumer files");
      }
      lines.push("");
    }
  }

  if (!includeCompatible && s.compatible > 0) {
    lines.push(
      `Note: ${s.compatible} compatible change(s) hidden in text output (use --include-compatible or --format json to inspect all).`
    );
  }

  if (report.unsupported.length > 0) {
    lines.push("");
    lines.push(`Unsupported / manual-review constructs (${report.unsupported.length}):`);
    for (const u of report.unsupported) {
      lines.push(`  - [${u.source}] ${u.kind} at ${u.pointer}: ${u.message}`);
    }
  }

  if (report.inputs.consumer) {
    const cov = report.coverage;
    lines.push("");
    lines.push(
      `Scan coverage: ${cov.filesScanned} file(s) scanned, ${cov.filesSkipped} skipped, ${cov.resolvedCallsFound} resolved call(s), ${cov.dynamicCallsFound} unresolved dynamic call(s), ${cov.wrapperCallsFound} wrapper call(s)`
    );
    if (cov.truncated && cov.truncationReason) {
      lines.push(`  WARNING: Scan truncated — ${cov.truncationReason}`);
    }
    if (cov.unresolvedCalls.length > 0) {
      lines.push("  Unresolved dynamic calls:");
      for (const u of cov.unresolvedCalls) {
        lines.push(`    - ${u.file}:${u.line}:${u.column} (${u.matchKind} ${u.method}): ${u.reason}`);
      }
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}
