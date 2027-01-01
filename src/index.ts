export { analyzeCompatibility, type AnalyzeOptions } from "./analyzer.js";
export { loadConfig } from "./config.js";
export { compareSpecs } from "./diff/comparator.js";
export { SchemaSutureError, formatError, isSchemaSutureError } from "./errors.js";
export { attachConsumerImpacts } from "./matcher.js";
export { loadOpenApiFile, type LoadedSpecDocument } from "./parser/loader.js";
export {
  normalizePathTemplate,
  normalizeSpec,
  operationKey,
  type NormalizedOperation,
  type NormalizedParam,
  type NormalizedRequestBody,
  type NormalizedResponse,
  type NormalizedSchema,
  type NormalizedSpec
} from "./parser/normalizer.js";
export { LocalRefResolver, escapeJsonPointer, joinJsonPointer, unescapeJsonPointer } from "./parser/refs.js";
export { formatJsonReport } from "./reporters/json.js";
export { formatMarkdownReport } from "./reporters/markdown.js";
export { buildSarifLog, formatSarifReport, type SarifLog } from "./reporters/sarif.js";
export { formatTextReport } from "./reporters/text.js";
export { scanConsumerDirectory, type ScanResult, type ScannedCall } from "./scanner/astScanner.js";
export { walkConsumerDirectory } from "./scanner/walker.js";
export * from "./types.js";
