#!/usr/bin/env node
import { statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyzeCompatibility } from "./analyzer.js";
import { SchemaSutureError, formatError } from "./errors.js";
import { formatJsonReport } from "./reporters/json.js";
import { formatMarkdownReport } from "./reporters/markdown.js";
import { formatSarifReport } from "./reporters/sarif.js";
import { formatTextReport } from "./reporters/text.js";
import {
  TOOL_NAME,
  TOOL_VERSION,
  type FailOnThreshold,
  type OutputFormat
} from "./types.js";

const VALID_FORMATS = new Set<OutputFormat>(["text", "json", "markdown", "sarif"]);
const VALID_FAIL_ON = new Set<FailOnThreshold>(["breaking", "potential", "none"]);

const HELP_TEXT = `${TOOL_NAME} v${TOOL_VERSION} — Local-first OpenAPI compatibility & TypeScript consumer impact analyzer

Usage:
  ${TOOL_NAME} diff <old> <new> [options]

Options:
  --consumer <dir>         Local TypeScript consumer directory to scan for impacts
  --config <file>          Optional YAML/JSON config file (wrappers, ignorePaths, limits)
  --format <fmt>           Output format: text | json | markdown | sarif (default: text)
  --fail-on <threshold>    Exit 1 threshold: breaking | potential | none (default: breaking)
  --out <file>             Write report output to a file instead of stdout
  --include-compatible     Show compatible changes in text/markdown output
  -h, --help               Show this help text
  -v, --version            Show version

Exit codes:
  0  Clear (no breach of --fail-on threshold)
  1  Compatibility threshold breached
  2  Invalid input, malformed spec, or runtime error
`;

interface ParsedArgs {
  command?: "help" | "version" | "diff";
  baseline?: string;
  proposed?: string;
  consumerDir?: string | undefined;
  configPath?: string | undefined;
  format: OutputFormat;
  failOn: FailOnThreshold;
  outFile?: string | undefined;
  includeCompatible: boolean;
}

function readOptionValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value?.trim() || value.startsWith("-")) {
    throw new SchemaSutureError(
      "INVALID_CLI_ARGS",
      `Option "${flag}" requires a value.`,
      `Run "${TOOL_NAME} --help" for usage.`
    );
  }
  return value;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  if (argv.length === 0) {
    return {
      command: "help",
      format: "text",
      failOn: "breaking",
      includeCompatible: false
    };
  }

  const first = argv[0];
  if (first === "-h" || first === "--help" || first === "help") {
    return {
      command: "help",
      format: "text",
      failOn: "breaking",
      includeCompatible: false
    };
  }
  if (first === "-v" || first === "--version") {
    return {
      command: "version",
      format: "text",
      failOn: "breaking",
      includeCompatible: false
    };
  }
  if (first !== "diff") {
    throw new SchemaSutureError(
      "UNKNOWN_COMMAND",
      `Unknown command "${first}".`,
      `Use "${TOOL_NAME} diff <old> <new>" or "${TOOL_NAME} --help".`
    );
  }

  const positionals: string[] = [];
  let consumerDir: string | undefined;
  let configPath: string | undefined;
  let format: OutputFormat = "text";
  let failOn: FailOnThreshold = "breaking";
  let outFile: string | undefined;
  let includeCompatible = false;

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (/^--(?:consumer|config|out)=\s*$/.test(token)) {
      throw new SchemaSutureError("INVALID_CLI_ARGS", `Option "${token.split("=")[0]}" requires a value.`);
    }
    if (token === "-h" || token === "--help") {
      return {
        command: "help",
        format: "text",
        failOn: "breaking",
        includeCompatible: false
      };
    } else if (token === "--consumer") {
      consumerDir = readOptionValue(argv, i, "--consumer");
      i += 1;
    } else if (token.startsWith("--consumer=")) {
      consumerDir = token.slice("--consumer=".length);
    } else if (token === "--config") {
      configPath = readOptionValue(argv, i, "--config");
      i += 1;
    } else if (token.startsWith("--config=")) {
      configPath = token.slice("--config=".length);
    } else if (token === "--format") {
      const val = readOptionValue(argv, i, "--format") as OutputFormat;
      if (!VALID_FORMATS.has(val)) {
        throw new SchemaSutureError(
          "INVALID_FORMAT",
          `Invalid --format value "${val}". Expected text, json, markdown, or sarif.`
        );
      }
      format = val;
      i += 1;
    } else if (token.startsWith("--format=")) {
      const val = token.slice("--format=".length) as OutputFormat;
      if (!VALID_FORMATS.has(val)) {
        throw new SchemaSutureError(
          "INVALID_FORMAT",
          `Invalid --format value "${val}". Expected text, json, markdown, or sarif.`
        );
      }
      format = val;
    } else if (token === "--fail-on") {
      const val = readOptionValue(argv, i, "--fail-on") as FailOnThreshold;
      if (!VALID_FAIL_ON.has(val)) {
        throw new SchemaSutureError(
          "INVALID_FAIL_ON",
          `Invalid --fail-on value "${val}". Expected breaking, potential, or none.`
        );
      }
      failOn = val;
      i += 1;
    } else if (token.startsWith("--fail-on=")) {
      const val = token.slice("--fail-on=".length) as FailOnThreshold;
      if (!VALID_FAIL_ON.has(val)) {
        throw new SchemaSutureError(
          "INVALID_FAIL_ON",
          `Invalid --fail-on value "${val}". Expected breaking, potential, or none.`
        );
      }
      failOn = val;
    } else if (token === "--out") {
      outFile = readOptionValue(argv, i, "--out");
      i += 1;
    } else if (token.startsWith("--out=")) {
      outFile = token.slice("--out=".length);
    } else if (token === "--include-compatible") {
      includeCompatible = true;
    } else if (token.startsWith("-")) {
      throw new SchemaSutureError(
        "UNKNOWN_OPTION",
        `Unknown option "${token}".`,
        `Run "${TOOL_NAME} --help" for supported options.`
      );
    } else {
      positionals.push(token);
    }
  }

  if (positionals.length !== 2) {
    throw new SchemaSutureError(
      "INVALID_CLI_ARGS",
      `Expected exactly 2 OpenAPI file arguments (<old> <new>), got ${positionals.length}.`,
      `Usage: ${TOOL_NAME} diff <old> <new> [options]`
    );
  }

  return {
    command: "diff",
    baseline: positionals[0]!,
    proposed: positionals[1]!,
    consumerDir,
    configPath,
    format,
    failOn,
    outFile,
    includeCompatible
  };
}

export function runCli(argv: string[]): number {
  try {
    const args = parseCliArgs(argv);
    if (args.command === "help") {
      process.stdout.write(HELP_TEXT);
      return 0;
    }
    if (args.command === "version") {
      process.stdout.write(`${TOOL_VERSION}\n`);
      return 0;
    }

    const report = analyzeCompatibility({
      baselinePath: args.baseline!,
      proposedPath: args.proposed!,
      consumerDir: args.consumerDir,
      configPath: args.configPath,
      failOn: args.failOn
    });

    let rendered: string;
    switch (args.format) {
      case "json":
        rendered = formatJsonReport(report);
        break;
      case "markdown":
        rendered = formatMarkdownReport(report, { includeCompatible: args.includeCompatible });
        break;
      case "sarif":
        rendered = formatSarifReport(report);
        break;
      case "text":
      default:
        rendered = formatTextReport(report, { includeCompatible: args.includeCompatible });
        break;
    }

    if (args.outFile) {
      const output = statSync(args.outFile, { throwIfNoEntry: false });
      for (const input of [args.baseline, args.proposed, args.configPath]) {
        if (!input || !output) continue;
        const source = statSync(input);
        if (source.dev === output.dev && source.ino === output.ino) {
          throw new SchemaSutureError("OUTPUT_IS_INPUT", "Report destination refers to an input file.");
        }
      }
      writeFileSync(resolve(args.outFile), rendered, "utf8");
    } else {
      process.stdout.write(rendered);
    }

    return report.summary.exitCode;
  } catch (error) {
    process.stderr.write(`Error: ${formatError(error)}\n`);
    return 2;
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/cli.js") ||
    process.argv[1].endsWith("\\cli.js") ||
    process.argv[1].endsWith("/schema-suture"));

if (isDirectExecution) {
  process.exitCode = runCli(process.argv.slice(2));
}
