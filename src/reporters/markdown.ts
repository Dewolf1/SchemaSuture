import type { AnalysisReport, ChangeRecord } from "../types.js";

function escapeMdCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function severityBadge(severity: ChangeRecord["severity"]): string {
  switch (severity) {
    case "breaking":
      return "BREAKING";
    case "potential":
      return "POTENTIAL";
    case "compatible":
      return "COMPATIBLE";
  }
}

export function formatMarkdownReport(
  report: AnalysisReport,
  options: { includeCompatible?: boolean } = {}
): string {
  const includeCompatible = options.includeCompatible ?? false;
  const s = report.summary;
  const lines: string[] = [];

  lines.push("# SchemaSuture Compatibility Report");
  lines.push("");
  lines.push(
    `- **Baseline:** \`${report.inputs.baseline}\` (OpenAPI ${report.inputs.baselineOpenApiVersion})`
  );
  lines.push(
    `- **Proposed:** \`${report.inputs.proposed}\` (OpenAPI ${report.inputs.proposedOpenApiVersion})`
  );
  if (report.inputs.consumer) {
    lines.push(`- **Consumer:** \`${report.inputs.consumer}\``);
  }
  lines.push(
    `- **Gate (\`--fail-on ${s.failOn}\`):** **${s.thresholdBreached ? "FAIL" : "PASS"}** (exit code \`${s.exitCode}\`)`
  );
  lines.push("");

  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Count |");
  lines.push("| --- | ---: |");
  lines.push(`| Breaking changes | ${s.breaking} |`);
  lines.push(`| Potential breaking changes | ${s.potential} |`);
  lines.push(`| Compatible changes | ${s.compatible} |`);
  if (report.inputs.consumer) {
    lines.push(`| Impacted changes | ${s.impactedChanges} |`);
    lines.push(`| Confirmed impacts | ${s.confirmedImpacts} |`);
    lines.push(`| Probable impacts | ${s.probableImpacts} |`);
    lines.push(`| Unresolved dynamic calls | ${s.unresolvedCalls} |`);
  }
  lines.push(`| Unsupported constructs | ${s.unsupportedConstructs} |`);
  lines.push("");

  const visible = includeCompatible
    ? report.changes
    : report.changes.filter((c) => c.severity !== "compatible");

  lines.push("## Findings");
  lines.push("");
  if (visible.length === 0) {
    lines.push("No breaking or potential compatibility issues detected.");
    lines.push("");
  } else {
    lines.push("| ID | Severity | Operation | Direction | Summary | Impacts |");
    lines.push("| --- | --- | --- | --- | --- | ---: |");
    for (const c of visible) {
      lines.push(
        `| \`${c.id}\` | ${severityBadge(c.severity)} | \`${c.method} ${escapeMdCell(c.path)}\` | ${c.direction} | ${escapeMdCell(c.summary)} | ${c.impacts.length} |`
      );
    }
    lines.push("");

    for (const c of visible) {
      lines.push(`### ${c.id}: ${c.method} \`${c.path}\` (${severityBadge(c.severity)})`);
      lines.push("");
      lines.push(`- **Rule:** \`${c.ruleId}\``);
      lines.push(`- **Direction:** \`${c.direction}\``);
      lines.push(`- **Pointer:** \`${c.pointer}\``);
      lines.push(`- **Summary:** ${c.summary}`);
      lines.push(`- **Reason:** ${c.reason}`);
      if (c.impacts.length > 0) {
        lines.push("");
        lines.push("**Consumer Evidence:**");
        lines.push("");
        for (const imp of c.impacts) {
          lines.push(
            `- \`${imp.file}:${imp.line}:${imp.column}\` (**${imp.confidence}**, \`${imp.matchKind}\`) — ${imp.why}`
          );
          lines.push("");
          const fence = "`".repeat(Math.max(2, ...(imp.snippet.match(/`+/g) ?? []).map(run => run.length)) + 1);
          lines.push(`${fence}ts`);
          lines.push(imp.snippet);
          lines.push(fence);
        }
      } else if (report.inputs.consumer && c.severity !== "compatible") {
        lines.push("- **Consumer Evidence:** No syntactic matches found in scanned consumer files.");
      }
      lines.push("");
    }
  }

  if (report.unsupported.length > 0) {
    lines.push("## Unsupported / Manual Review Constructs");
    lines.push("");
    for (const u of report.unsupported) {
      lines.push(`- **[${u.source}]** \`${u.kind}\` at \`${u.pointer}\`: ${u.message}`);
    }
    lines.push("");
  }

  if (report.inputs.consumer) {
    const cov = report.coverage;
    lines.push("## Scan Coverage & Limitations");
    lines.push("");
    lines.push(
      `Scanned **${cov.filesScanned}** file(s) (${cov.filesSkipped} skipped). Found **${cov.resolvedCallsFound}** resolved HTTP call(s), **${cov.dynamicCallsFound}** unresolved dynamic call(s), and **${cov.wrapperCallsFound}** configured wrapper call(s).`
    );
    if (cov.truncated && cov.truncationReason) {
      lines.push("");
      lines.push(`> **Warning:** Scan truncated — ${cov.truncationReason}`);
    }
    if (cov.unresolvedCalls.length > 0) {
      lines.push("");
      lines.push("### Unresolved Dynamic Calls");
      lines.push("");
      for (const u of cov.unresolvedCalls) {
        lines.push(
          `- \`${u.file}:${u.line}:${u.column}\` (\`${u.matchKind} ${u.method}\`): ${u.reason}`
        );
      }
    }
    lines.push("");
    lines.push("### Known Limitations");
    lines.push("");
    for (const lim of cov.limitations) {
      lines.push(`- ${lim}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}
