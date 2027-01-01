import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import ts from "typescript";
import { normalizePathTemplate } from "../parser/normalizer.js";
import type {
  HttpMethod,
  ScanCoverage,
  SchemaSutureConfig,
  UnresolvedCallRecord,
  WrapperPattern
} from "../types.js";
import { walkConsumerDirectory } from "./walker.js";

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

const AXIOS_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options"
]);

export interface PropertyAccessEvidence {
  /** Normalized field path relative to response payload (e.g. "fullName" or "items[].status"). */
  fieldPath: string;
  line: number;
  column: number;
  snippet: string;
}

export interface RequestFieldEvidence {
  key: string;
  literalObject?: boolean;
  literalValue?: string | number | boolean | null | undefined;
  line: number;
  column: number;
  snippet: string;
}

export interface ScannedCall {
  file: string;
  line: number;
  column: number;
  snippet: string;
  matchKind: "fetch" | "axios" | "wrapper";
  method: HttpMethod;
  rawUrl: string;
  normalizedPath: string;
  queryParamKeys: string[];
  queryParamsLiteralKnown: boolean;
  headerKeys: string[];
  hasRequestBody: boolean;
  requestBodyInline: boolean;
  requestBodyKeys: RequestFieldEvidence[];
  responseReads: PropertyAccessEvidence[];
  responseBodyBound: boolean;
  checksResponseStatus: boolean;
  wrapperCallee?: string | undefined;
}

export interface ScanResult {
  calls: ScannedCall[];
  coverage: ScanCoverage;
}

interface UrlResolution {
  rawUrl: string;
  normalizedPath: string;
  queryKeysFromUrl: string[];
  resolved: boolean;
  outsideBase?: boolean;
  reason?: string | undefined;
}

const DEFAULT_LIMITATIONS: string[] = [
  "Only TypeScript files (.ts, .tsx, .mts, .cts) are scanned; generated files, node_modules, .git, and symlinks leaving the consumer root are skipped.",
  "Analysis is syntactic and intraprocedural (local const strings, simple template literals, axios.create instances, and configured wrapper patterns); cross-file dataflow and runtime execution are not performed.",
  "Dynamic URL expressions (computed variables, helper function calls) are recorded as unresolved rather than guessed."
];

function getLineColSnippet(
  sourceFile: ts.SourceFile,
  node: ts.Node
): { line: number; column: number; snippet: string } {
  const start = node.getStart(sourceFile);
  const pos = sourceFile.getLineAndCharacterOfPosition(start);
  const lineStart = sourceFile.getPositionOfLineAndCharacter(pos.line, 0);
  const lineEndPos = sourceFile.getLineEndOfPosition(lineStart);
  const rawLine = sourceFile.text.slice(lineStart, lineEndPos).trim();
  const snippet = rawLine.length > 160 ? `${rawLine.slice(0, 157)}...` : rawLine;
  return {
    line: pos.line + 1,
    column: pos.character + 1,
    snippet
  };
}

function getCalleeName(expr: ts.Expression): string | undefined {
  if (expr.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const left = getCalleeName(expr.expression);
    return left ? `${left}.${expr.name.text}` : undefined;
  }
  return undefined;
}

// Bind only the supplied source text. No compiler host access to disk, imports or libraries.
function localChecker(source: ts.SourceFile): ts.TypeChecker {
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
  const host: ts.CompilerHost = {
    getSourceFile: name => name === source.fileName ? source : undefined,
    getDefaultLibFileName: () => "", writeFile: () => {}, getCurrentDirectory: () => "",
    getDirectories: () => [], fileExists: name => name === source.fileName,
    readFile: name => name === source.fileName ? source.text : undefined,
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n"
  };
  return ts.createProgram([source.fileName], options, host).getTypeChecker();
}

function constInitializer(id: ts.Identifier, checker: ts.TypeChecker): ts.Expression | undefined {
  const decl = checker.getSymbolAtLocation(id)?.valueDeclaration;
  if (decl && ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) &&
      (decl.parent.flags & ts.NodeFlags.Const) && decl.getStart() < id.getStart()) return decl.initializer;
  return undefined;
}

function resolveExpressionToTemplate(
  expr: ts.Expression,
  bindings: ts.TypeChecker,
  visited: Set<string> = new Set(),
  depth = 0
): string | undefined {
  if (depth > 8) {
    return undefined;
  }

  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return resolveExpressionToTemplate(expr.expression, bindings, visited, depth + 1);
  }

  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }

  if (ts.isTemplateExpression(expr)) {
    let result = expr.head.text;
    for (const span of expr.templateSpans) {
      const inner = resolveExpressionToTemplate(span.expression, bindings, visited, depth + 1);
      if (inner !== undefined) {
        result += inner;
      } else if (result.includes("?") || (result.endsWith("/") && ts.isIdentifier(span.expression) &&
          /^(?:$|[/?#])/.test(span.literal.text))) {
        result += "{}";
      } else {
        return undefined;
      }
      result += span.literal.text;
    }
    return result;
  }

  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveExpressionToTemplate(expr.left, bindings, visited, depth + 1);
    const right = resolveExpressionToTemplate(expr.right, bindings, visited, depth + 1);
    if (left !== undefined && right !== undefined) {
      return `${left}${right}`;
    }
    if (left !== undefined && left.endsWith("/") && ts.isIdentifier(expr.right)) {
      return `${left}{}`;
    }
    return undefined;
  }

  if (ts.isIdentifier(expr)) {
    if (visited.has(expr.text)) {
      return undefined;
    }
    const bound = constInitializer(expr, bindings);
    if (!bound) {
      return undefined;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(expr.text);
    return resolveExpressionToTemplate(bound, bindings, nextVisited, depth + 1);
  }

  return undefined;
}

function stripBaseUrls(rawUrl: string, baseUrls: string[]): string {
  let candidate = rawUrl.trim();
  const sortedBases = [...baseUrls]
    .map((b) => b.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const base of sortedBases) {
    if (candidate === base) {
      return "/";
    }
    if (candidate.startsWith(`${base}/`)) {
      candidate = candidate.slice(base.length);
      return candidate;
    }
  }

  // Strip full HTTP(S) origin if present.
  const schemeMatch = /^https?:\/\/[^/?#]+(.*)$/i.exec(candidate);
  if (schemeMatch && schemeMatch[1] !== undefined) {
    candidate = schemeMatch[1] || "/";
  }

  return candidate;
}

function resolveUrlExpression(
  expr: ts.Expression,
  bindings: ts.TypeChecker,
  baseUrls: string[],
  instanceBaseUrl?: string
): UrlResolution {
  const combinedBaseUrls = instanceBaseUrl ? [instanceBaseUrl, ...baseUrls] : baseUrls;
  const rawTemplate = resolveExpressionToTemplate(expr, bindings);
  if (rawTemplate === undefined) {
    return {
      rawUrl: expr.getText(),
      normalizedPath: "",
      queryKeysFromUrl: [],
      resolved: false,
      reason: "URL is computed dynamically from an expression or external variable."
    };
  }

  // Reject bare dynamic placeholder (e.g. `{}`) with no leading path slash.
  if (rawTemplate === "{}" || (!rawTemplate.includes("/") && !rawTemplate.startsWith("http"))) {
    return {
      rawUrl: rawTemplate,
      normalizedPath: "",
      queryKeysFromUrl: [],
      resolved: false,
      reason: `URL "${rawTemplate}" does not resolve to a recognizable API path.`
    };
  }

  let effectiveUrl = rawTemplate;
  if (
    instanceBaseUrl &&
    !/^https?:\/\//i.test(effectiveUrl) && !effectiveUrl.startsWith("//") &&
    !effectiveUrl.startsWith(instanceBaseUrl)
  ) {
    const cleanBase = instanceBaseUrl.replace(/\/+$/, "");
    const cleanRel = effectiveUrl.startsWith("/") ? effectiveUrl : `/${effectiveUrl}`;
    effectiveUrl = `${cleanBase}${cleanRel}`;
  }

  if (effectiveUrl.startsWith("//") || (/^https?:\/\//i.test(effectiveUrl) && baseUrls.length > 0 &&
      !baseUrls.some(base => {
        const prefix = base.replace(/\/+$/, "");
        return effectiveUrl === prefix || ["/", "?", "#"].some(separator => effectiveUrl.startsWith(prefix + separator));
      }))) {
    return { rawUrl: effectiveUrl, normalizedPath: "", queryKeysFromUrl: [], resolved: false, outsideBase: true };
  }
  const stripped = stripBaseUrls(effectiveUrl, combinedBaseUrls);
  const hashIdx = stripped.indexOf("#");
  const withoutHash = hashIdx >= 0 ? stripped.slice(0, hashIdx) : stripped;
  const qIdx = withoutHash.indexOf("?");
  const pathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const queryPart = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";

  const queryKeysFromUrl: string[] = [];
  if (queryPart) {
    for (const pair of queryPart.split("&")) {
      const eqIdx = pair.indexOf("=");
      const key = (eqIdx >= 0 ? pair.slice(0, eqIdx) : pair).trim();
      if (key && !key.includes("{}")) {
        queryKeysFromUrl.push(key);
      }
    }
  }

  let normalized = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  normalized = normalizePathTemplate(normalized);

  // If the entire path is just `/{}` or contains trailing unresolved dynamic segments with no static anchor
  if (normalized === "/{}") {
    return {
      rawUrl: rawTemplate,
      normalizedPath: "",
      queryKeysFromUrl,
      resolved: false,
      reason: "URL resolved only to a dynamic placeholder without static path segments."
    };
  }

  // Collapse `{}` adjacent to colon style `:id` just in case.
  normalized = normalized.replaceAll(/\/:[a-zA-Z0-9_]+/g, "/{}");

  return {
    rawUrl: effectiveUrl,
    normalizedPath: normalized,
    queryKeysFromUrl,
    resolved: true
  };
}

function getPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function findObjectProperty(
  obj: ts.ObjectLiteralExpression,
  propName: string
): ts.Expression | undefined {
  for (const prop of [...obj.properties].reverse()) {
    if (ts.isPropertyAssignment(prop) && getPropertyName(prop.name) === propName) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name;
    }
  }
  return undefined;
}

function extractObjectLiteralKeys(
  sourceFile: ts.SourceFile,
  expr: ts.Expression
): { inline: boolean; keys: RequestFieldEvidence[] } {
  const unwrapped =
    ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) ? expr.expression : expr;

  if (!ts.isObjectLiteralExpression(unwrapped)) {
    return { inline: false, keys: [] };
  }

  const keys: RequestFieldEvidence[] = [];
  for (const prop of unwrapped.properties) {
    if (ts.isSpreadAssignment(prop)) {
      // Spread means object keys are not fully known inline.
      return { inline: false, keys };
    }
    if (ts.isPropertyAssignment(prop)) {
      const name = getPropertyName(prop.name);
      if (!name) return { inline: false, keys };
      const value = prop.initializer;
      const literalValue = ts.isStringLiteralLike(value) ? value.text : ts.isNumericLiteral(value) ? Number(value.text)
        : value.kind === ts.SyntaxKind.TrueKeyword ? true : value.kind === ts.SyntaxKind.FalseKeyword ? false
        : value.kind === ts.SyntaxKind.NullKeyword ? null : undefined;
      keys.push({ key: name, literalValue, ...getLineColSnippet(sourceFile, prop) });
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      keys.push({ key: prop.name.text, ...getLineColSnippet(sourceFile, prop) });
    }
  }
  return { inline: true, keys };
}

function extractBodyKeys(
  sourceFile: ts.SourceFile,
  expr: ts.Expression
): { inline: boolean; keys: RequestFieldEvidence[] } {
  const unwrapped =
    ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) ? expr.expression : expr;

  if (
    ts.isCallExpression(unwrapped) &&
    getCalleeName(unwrapped.expression) === "JSON.stringify" &&
    unwrapped.arguments.length >= 1
  ) {
      return extractBodyKeys(sourceFile, unwrapped.arguments[0]!);
  }

  const result = extractObjectLiteralKeys(sourceFile, unwrapped);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (!ts.isPropertyAssignment(prop) || !ts.isObjectLiteralExpression(prop.initializer)) continue;
      const name = getPropertyName(prop.name);
      const parent = result.keys.find(k => k.key === name);
      if (!parent) continue;
      const child = extractBodyKeys(sourceFile, prop.initializer);
      parent.literalObject = child.inline;
      result.keys.push(...child.keys.map(k => ({ ...k, key: `${name}.${k.key}` })));
    }
  }
  return result;
}

function extractMethodFromExpr(
  expr: ts.Expression | undefined,
  bindings: ts.TypeChecker
): HttpMethod | undefined {
  if (!expr) {
    return undefined;
  }
  const str = resolveExpressionToTemplate(expr, bindings);
  if (!str) {
    return undefined;
  }
  const upper = str.trim().toUpperCase() as HttpMethod;
  return VALID_METHODS.has(upper) ? upper : undefined;
}

function findEnclosingScope(node: ts.Node): ts.Node {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (
      ts.isBlock(curr) ||
      ts.isFunctionLike(curr) ||
      ts.isSourceFile(curr)
    ) {
      return curr;
    }
    curr = curr.parent;
  }
  return node.getSourceFile();
}

function collectDestructuredReads(
  sourceFile: ts.SourceFile,
  pattern: ts.ObjectBindingPattern,
  prefix: string | undefined,
  out: PropertyAccessEvidence[]
): void {
  for (const elem of pattern.elements) {
    const propName = elem.propertyName
      ? getPropertyName(elem.propertyName)
      : ts.isIdentifier(elem.name)
        ? elem.name.text
        : undefined;
    if (!propName) {
      continue;
    }
    const fieldPath = prefix ? `${prefix}.${propName}` : propName;
    out.push({ fieldPath, ...getLineColSnippet(sourceFile, elem) });
    if (ts.isObjectBindingPattern(elem.name)) {
      collectDestructuredReads(sourceFile, elem.name, fieldPath, out);
    }
  }
}

function collectMemberReadsForIdentifiers(
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
  scope: ts.Node,
  identifiers: Map<ts.Symbol | undefined, string>, // identifierName -> basePrefix (e.g. "" or "data" or "items[]")
  out: PropertyAccessEvidence[],
  checksStatusRef: { value: boolean },
  responseIdentifiers: Set<ts.Symbol | undefined>,
  depth = 0
): void {
  if (depth > 2) {
    return;
  }

  const extraIdentifiers = new Map<ts.Symbol | undefined, string>();

  function buildChainPath(expr: ts.Node): { rootId: ts.Symbol | undefined; path: string; node: ts.Node } | undefined {
    const segments: string[] = [];
    let current: ts.Node = expr;
    let lastValidNode: ts.Node = expr;

    while (true) {
      if (ts.isPropertyAccessExpression(current) || ts.isPropertyAccessChain(current)) {
        segments.unshift(current.name.text);
        current = current.expression;
      } else if (ts.isElementAccessExpression(current) || ts.isElementAccessChain(current)) {
        if (ts.isStringLiteral(current.argumentExpression)) {
          segments.unshift(current.argumentExpression.text);
        } else {
          segments.unshift("[]");
        }
        current = current.expression;
      } else if (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) {
        current = current.expression;
      } else {
        break;
      }
      lastValidNode = expr;
    }

    if (ts.isIdentifier(current) && segments.length > 0) {
      return { rootId: checker.getSymbolAtLocation(current), path: segments.join(".").replaceAll(".[]", "[]"), node: lastValidNode };
    }
    return undefined;
  }

  function joinPrefix(prefix: string, suffix: string): string {
    if (!prefix) {
      return suffix;
    }
    if (suffix.startsWith("[]")) {
      return `${prefix}${suffix}`;
    }
    return `${prefix}.${suffix}`;
  }

  function visit(node: ts.Node): void {
    // Track `res.status` checks
    if (
      (ts.isPropertyAccessExpression(node) || ts.isPropertyAccessChain(node)) &&
      ts.isIdentifier(node.expression) &&
      responseIdentifiers.has(checker.getSymbolAtLocation(node.expression)) &&
      node.name.text === "status"
    ) {
      checksStatusRef.value = true;
    }

    // Track `const { a, b } = data;`
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = ts.isAwaitExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      if (ts.isIdentifier(init) && identifiers.has(checker.getSymbolAtLocation(init))) {
        const basePrefix = identifiers.get(checker.getSymbolAtLocation(init))!;
        if (ts.isObjectBindingPattern(node.name)) {
          collectDestructuredReads(sourceFile, node.name, basePrefix || undefined, out);
        } else if (ts.isIdentifier(node.name)) {
          extraIdentifiers.set(checker.getSymbolAtLocation(node.name), basePrefix);
        }
      } else {
        const chain = buildChainPath(init);
        if (chain && identifiers.has(chain.rootId)) {
          const base = joinPrefix(identifiers.get(chain.rootId)!, chain.path);
          if (ts.isObjectBindingPattern(node.name)) {
            collectDestructuredReads(sourceFile, node.name, base || undefined, out);
          } else if (ts.isIdentifier(node.name)) {
            extraIdentifiers.set(checker.getSymbolAtLocation(node.name), base);
          }
        }
      }
    }

    // Track array iterations: `data.items.map((item) => item.status)` or `data.map((item) => ...)`
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ["map", "forEach", "filter", "find", "some", "every"].includes(node.expression.name.text) &&
      node.arguments.length >= 1
    ) {
      const receiver = node.expression.expression;
      const callback = node.arguments[0]!;
      let arrayPrefix: string | undefined;
      if (ts.isIdentifier(receiver) && identifiers.has(checker.getSymbolAtLocation(receiver))) {
        arrayPrefix = joinPrefix(identifiers.get(checker.getSymbolAtLocation(receiver))!, "[]");
      } else {
        const chain = buildChainPath(receiver);
        if (chain && identifiers.has(chain.rootId)) {
          arrayPrefix = joinPrefix(joinPrefix(identifiers.get(chain.rootId)!, chain.path), "[]");
        }
      }

      if (
        arrayPrefix &&
        (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
        callback.parameters.length >= 1
      ) {
        const firstParam = callback.parameters[0]!;
        if (ts.isIdentifier(firstParam.name)) {
          const cbMap = new Map([[checker.getSymbolAtLocation(firstParam.name), arrayPrefix]]);
          collectMemberReadsForIdentifiers(
            checker,
            sourceFile,
            callback.body,
            cbMap,
            out,
            checksStatusRef,
            responseIdentifiers,
            depth + 1
          );
        } else if (ts.isObjectBindingPattern(firstParam.name)) {
          collectDestructuredReads(sourceFile, firstParam.name, arrayPrefix, out);
        }
      }
    }

    // Track `for (const item of data.items)` / `for (const item of data)`
    if (
      ts.isForOfStatement(node) &&
      ts.isVariableDeclarationList(node.initializer) &&
      node.initializer.declarations.length === 1
    ) {
      const decl = node.initializer.declarations[0]!;
      let arrayPrefix: string | undefined;
      if (ts.isIdentifier(node.expression) && identifiers.has(checker.getSymbolAtLocation(node.expression))) {
        arrayPrefix = joinPrefix(identifiers.get(checker.getSymbolAtLocation(node.expression))!, "[]");
      } else {
        const chain = buildChainPath(node.expression);
        if (chain && identifiers.has(chain.rootId)) {
          arrayPrefix = joinPrefix(joinPrefix(identifiers.get(chain.rootId)!, chain.path), "[]");
        }
      }
      if (arrayPrefix) {
        if (ts.isIdentifier(decl.name)) {
          const loopMap = new Map([[checker.getSymbolAtLocation(decl.name), arrayPrefix]]);
          collectMemberReadsForIdentifiers(
            checker,
            sourceFile,
            node.statement,
            loopMap,
            out,
            checksStatusRef,
            responseIdentifiers,
            depth + 1
          );
        } else if (ts.isObjectBindingPattern(decl.name)) {
          collectDestructuredReads(sourceFile, decl.name, arrayPrefix, out);
        }
      }
    }

    // Direct property access on a tracked identifier (capture outermost access only if not parented by another access).
    if (ts.isPropertyAccessExpression(node) || ts.isPropertyAccessChain(node)) {
      const parentIsAccess =
        node.parent &&
        (ts.isPropertyAccessExpression(node.parent) ||
          ts.isPropertyAccessChain(node.parent) ||
          ts.isElementAccessExpression(node.parent) ||
          ts.isElementAccessChain(node.parent)) &&
        node.parent.expression === node;

      if (!parentIsAccess) {
        const chain = buildChainPath(node);
        if (chain && identifiers.has(chain.rootId)) {
          const full = joinPrefix(identifiers.get(chain.rootId)!, chain.path);
          // Skip array method names at the leaf (e.g. `items.map`) and JS boilerplate.
          const cleaned = full.replace(/\.(map|forEach|filter|find|some|every|json|text|length|toString|trim)$/, "");
          if (cleaned && cleaned !== identifiers.get(chain.rootId)) {
            out.push({ fieldPath: cleaned, ...getLineColSnippet(sourceFile, node) });
          }
          // Also record intermediate segments when reading nested objects (e.g. `user.profile.avatar` records `profile` too).
          const parts = cleaned.split(".");
          for (let i = 1; i < parts.length; i++) {
            const prefixPath = parts.slice(0, i).join(".");
            if (prefixPath && !prefixPath.endsWith("[]")) {
              out.push({ fieldPath: prefixPath, ...getLineColSnippet(sourceFile, node) });
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(scope);

  if (extraIdentifiers.size > 0 && depth < 1) {
    collectMemberReadsForIdentifiers(
      checker,
      sourceFile,
      scope,
      extraIdentifiers,
      out,
      checksStatusRef,
      responseIdentifiers,
      depth + 1
    );
  }
}

function unwrapUpward(node: ts.Node): ts.Node {
  let curr = node;
  while (
    curr.parent &&
    (ts.isAwaitExpression(curr.parent) ||
      ts.isParenthesizedExpression(curr.parent) ||
      ts.isAsExpression(curr.parent) ||
      ts.isTypeAssertionExpression(curr.parent) ||
      ts.isNonNullExpression(curr.parent))
  ) {
    curr = curr.parent;
  }
  return curr;
}

function analyzeResponseBinding(
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
  callNode: ts.CallExpression,
  mode: "fetch" | "axios" | "wrapper"
): {
  reads: PropertyAccessEvidence[];
  bodyBound: boolean;
  checksStatus: boolean;
} {
  const reads: PropertyAccessEvidence[] = [];
  const checksStatusRef = { value: false };
  const scope = findEnclosingScope(callNode);
  const dataIdentifiers = new Map<ts.Symbol | undefined, string>();
  const responseIdentifiers = new Set<ts.Symbol | undefined>();
  let bodyBound = false;

  // Unwrap `await`, parens, `as T`, `!` around the call expression.
  const expr = unwrapUpward(callNode);
  const parent = expr.parent;

  if (mode === "fetch") {
    // Pattern 1: const res = await fetch(...);
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      const responseSymbol = checker.getSymbolAtLocation(parent.name);
      responseIdentifiers.add(responseSymbol);
      // Scan scope for `res.json()` bindings and `res.status`.
      const findJsonBindings = (node: ts.Node): void => {
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          checker.getSymbolAtLocation(node.expression) === responseSymbol &&
          node.name.text === "status"
        ) {
          checksStatusRef.value = true;
        }
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          checker.getSymbolAtLocation(node.expression.expression) === responseSymbol &&
          node.expression.name.text === "json"
        ) {
          bodyBound = true;
          const jsonExpr = unwrapUpward(node);
          const jsonParent = jsonExpr.parent;
          if (ts.isVariableDeclaration(jsonParent)) {
            if (ts.isIdentifier(jsonParent.name)) {
              dataIdentifiers.set(checker.getSymbolAtLocation(jsonParent.name), "");
            } else if (ts.isObjectBindingPattern(jsonParent.name)) {
              collectDestructuredReads(sourceFile, jsonParent.name, undefined, reads);
            }
          } else if (ts.isPropertyAccessExpression(jsonParent)) {
            // e.g. `(await res.json()).fullName`
            let access = jsonParent;
            let path = access.name.text;
            reads.push({ fieldPath: path, ...getLineColSnippet(sourceFile, access) });
            while (ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access &&
                   !ts.isCallExpression(access.parent.parent)) {
              access = access.parent;
              path += `.${access.name.text}`;
              reads.push({ fieldPath: path, ...getLineColSnippet(sourceFile, access) });
            }
          }
        }
        ts.forEachChild(node, findJsonBindings);
      };
      findJsonBindings(scope);
    }

    // Pattern 2: fetch(...).then(r => r.json()).then(data => ...)
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.name.text === "then" &&
      ts.isCallExpression(parent.parent)
    ) {
      const thenCall = parent.parent;
      if (
        ts.isPropertyAccessExpression(thenCall.parent) &&
        thenCall.parent.name.text === "then" &&
        ts.isCallExpression(thenCall.parent.parent)
      ) {
        const secondThen = thenCall.parent.parent;
        const cb = secondThen.arguments[0];
        if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0]) {
          bodyBound = true;
          const p = cb.parameters[0];
          if (ts.isIdentifier(p.name)) {
            collectMemberReadsForIdentifiers(
              checker,
              sourceFile,
              cb.body,
              new Map([[checker.getSymbolAtLocation(p.name), ""]]),
              reads,
              checksStatusRef,
              responseIdentifiers
            );
          } else if (ts.isObjectBindingPattern(p.name)) {
            collectDestructuredReads(sourceFile, p.name, undefined, reads);
          }
        }
      }
    }
  } else if (mode === "axios") {
    if (ts.isVariableDeclaration(parent)) {
      if (ts.isIdentifier(parent.name)) {
        const responseSymbol = checker.getSymbolAtLocation(parent.name);
        responseIdentifiers.add(responseSymbol);
        bodyBound = true;
        // Scan for `res.data.foo` or `const user = res.data`
        const findDataAccess = (node: ts.Node): void => {
          if (
            ts.isPropertyAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            checker.getSymbolAtLocation(node.expression) === responseSymbol
          ) {
            if (node.name.text === "status") {
              checksStatusRef.value = true;
            } else if (node.name.text === "data") {
              const dataParent = unwrapUpward(node).parent;
              if (ts.isVariableDeclaration(dataParent)) {
                if (ts.isIdentifier(dataParent.name)) {
                  dataIdentifiers.set(checker.getSymbolAtLocation(dataParent.name), "");
                } else if (ts.isObjectBindingPattern(dataParent.name)) {
                  collectDestructuredReads(sourceFile, dataParent.name, undefined, reads);
                }
              }
            }
          }
          ts.forEachChild(node, findDataAccess);
        };
        findDataAccess(scope);
        // Also collect `res.data.foo` directly by seeding `res` with special handling below
        const rawAxiosReads: PropertyAccessEvidence[] = [];
        collectMemberReadsForIdentifiers(
          checker,
          sourceFile,
          scope,
          new Map([[checker.getSymbolAtLocation(parent.name), ""]]),
          rawAxiosReads,
          checksStatusRef,
          responseIdentifiers
        );
        for (const read of rawAxiosReads) {
          if (read.fieldPath.startsWith("data.")) {
            reads.push({ ...read, fieldPath: read.fieldPath.slice(5) });
          } else if (read.fieldPath.startsWith("data[].")) {
            reads.push({ ...read, fieldPath: read.fieldPath.slice(4) });
          }
        }
      } else if (ts.isObjectBindingPattern(parent.name)) {
        // const { data, status } = await axios.get(...)
        for (const elem of parent.name.elements) {
          const propName = elem.propertyName
            ? getPropertyName(elem.propertyName)
            : ts.isIdentifier(elem.name)
              ? elem.name.text
              : undefined;
          if (propName === "status") {
            checksStatusRef.value = true;
          }
          if (propName === "data") {
            bodyBound = true;
            if (ts.isIdentifier(elem.name)) {
              dataIdentifiers.set(checker.getSymbolAtLocation(elem.name), "");
            } else if (ts.isObjectBindingPattern(elem.name)) {
              collectDestructuredReads(sourceFile, elem.name, undefined, reads);
            }
          }
        }
      }
    }
  } else {
    // Wrapper call: assume return value may directly be parsed JSON payload.
    if (ts.isVariableDeclaration(parent)) {
      bodyBound = true;
      if (ts.isIdentifier(parent.name)) {
        dataIdentifiers.set(checker.getSymbolAtLocation(parent.name), "");
      } else if (ts.isObjectBindingPattern(parent.name)) {
        collectDestructuredReads(sourceFile, parent.name, undefined, reads);
      }
    }
  }

  if (dataIdentifiers.size > 0) {
    collectMemberReadsForIdentifiers(
      checker,
      sourceFile,
      scope,
      dataIdentifiers,
      reads,
      checksStatusRef,
      responseIdentifiers
    );
  }

  // Deduplicate reads deterministically
  const seen = new Set<string>();
  const deduped: PropertyAccessEvidence[] = [];
  for (const r of reads) {
    const key = `${r.fieldPath}:${r.line}:${r.column}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(r);
    }
  }

  deduped.sort((a, b) => {
    const byLine = a.line - b.line;
    if (byLine !== 0) return byLine;
    return a.fieldPath.localeCompare(b.fieldPath);
  });

  return {
    reads: deduped,
    bodyBound,
    checksStatus: checksStatusRef.value
  };
}

function axiosInstance(receiver: ts.Expression, checker: ts.TypeChecker): ts.CallExpression | undefined {
  if (!ts.isIdentifier(receiver)) return undefined;
  const init = constInitializer(receiver, checker);
  return init && ts.isCallExpression(init) && getCalleeName(init.expression) === "axios.create" ? init : undefined;
}

function uncertainOptions(options: ts.Expression | undefined): boolean {
  return Boolean(options && (!ts.isObjectLiteralExpression(options) || options.properties.some(p =>
    ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)))));
}

function matchWrapperPattern(
  callee: string,
  patterns: WrapperPattern[]
): WrapperPattern | undefined {
  return patterns.find((p) => p.callee === callee);
}

function scanSourceFile(
  relativePath: string,
  content: string,
  config: SchemaSutureConfig
): {
  calls: ScannedCall[];
  unresolved: UnresolvedCallRecord[];
  wrapperCount: number;
} {
  const scriptKind = relativePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    relativePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );

  const bindings = localChecker(sourceFile);

  const calls: ScannedCall[] = [];
  const unresolved: UnresolvedCallRecord[] = [];
  let wrapperCount = 0;

  function recordUnresolved(
    node: ts.CallExpression,
    matchKind: "fetch" | "axios" | "wrapper",
    method: HttpMethod | "UNKNOWN",
    reason: string
  ): void {
    unresolved.push({
      file: relativePath,
      ...getLineColSnippet(sourceFile, node),
      matchKind,
      method,
      reason
    });
  }

  function processFetchCall(node: ts.CallExpression): void {
    const urlArg = node.arguments[0];
    if (!urlArg) {
      return;
    }

    let method: HttpMethod = "GET";
    const headerKeys: string[] = [];
    let hasRequestBody = false;
    let requestBodyInline = false;
    let requestBodyKeys: RequestFieldEvidence[] = [];

    const optionsArg = node.arguments[1];
    if (uncertainOptions(optionsArg)) {
      recordUnresolved(node, "fetch", "UNKNOWN", "Fetch options may supply a dynamic method.");
      return;
    }
    if (optionsArg && ts.isObjectLiteralExpression(optionsArg)) {
      const parsedMethod = extractMethodFromExpr(
        findObjectProperty(optionsArg, "method"),
        bindings
      );
      if (!parsedMethod && findObjectProperty(optionsArg, "method")) {
        recordUnresolved(node, "fetch", "UNKNOWN", "Dynamic or unsupported HTTP method.");
        return;
      }
      if (parsedMethod) {
        method = parsedMethod;
      }

      const headersExpr = findObjectProperty(optionsArg, "headers");
      if (headersExpr) {
        const extracted = extractObjectLiteralKeys(sourceFile, headersExpr);
        headerKeys.push(...extracted.keys.map((k) => k.key.toLowerCase()));
      }

      const bodyExpr = findObjectProperty(optionsArg, "body");
      if (bodyExpr) {
        hasRequestBody = true;
        const extracted = extractBodyKeys(sourceFile, bodyExpr);
        requestBodyInline = extracted.inline;
        requestBodyKeys = extracted.keys;
      }
    }

    const urlRes = resolveUrlExpression(urlArg, bindings, config.baseUrls);
    if (urlRes.outsideBase) return;
    if (!urlRes.resolved) {
      recordUnresolved(node, "fetch", method, urlRes.reason ?? "Unresolved URL.");
      return;
    }

    const resp = analyzeResponseBinding(bindings, sourceFile, node, "fetch");
    calls.push({
      file: relativePath,
      ...getLineColSnippet(sourceFile, node),
      matchKind: "fetch",
      method,
      rawUrl: urlRes.rawUrl,
      normalizedPath: urlRes.normalizedPath,
      queryParamKeys: urlRes.queryKeysFromUrl,
      queryParamsLiteralKnown: !urlRes.rawUrl.split("?")[1]?.includes("{}"),
      headerKeys,
      hasRequestBody,
      requestBodyInline,
      requestBodyKeys,
      responseReads: resp.reads,
      responseBodyBound: resp.bodyBound,
      checksResponseStatus: resp.checksStatus
    });
  }

  function processAxiosCall(
    node: ts.CallExpression,
    method: HttpMethod,
    urlArg: ts.Expression | undefined,
    dataArg: ts.Expression | undefined,
    configArg: ts.Expression | undefined
  ): void {
    if (!urlArg) {
      recordUnresolved(node, "axios", method, "Axios call is missing a URL argument.");
      return;
    }

    const instance = ts.isPropertyAccessExpression(node.expression) ? axiosInstance(node.expression.expression, bindings) : undefined;
    const init = instance?.arguments[0];
    const override = configArg && ts.isObjectLiteralExpression(configArg) ? findObjectProperty(configArg, "baseURL") : undefined;
    const base = override ?? (init && ts.isObjectLiteralExpression(init) ? findObjectProperty(init, "baseURL") : undefined);
    const instanceBaseUrl = base && resolveExpressionToTemplate(base, bindings);
    if ((base && !instanceBaseUrl) || uncertainOptions(init) || uncertainOptions(configArg)) {
      recordUnresolved(node, "axios", method, "Axios base URL or configuration is dynamic.");
      return;
    }
    const urlRes = resolveUrlExpression(urlArg, bindings, config.baseUrls, instanceBaseUrl);
    if (urlRes.outsideBase) return;
    if (!urlRes.resolved) {
      recordUnresolved(node, "axios", method, urlRes.reason ?? "Unresolved URL.");
      return;
    }

    const headerKeys: string[] = [];
    const queryParamKeys = [...urlRes.queryKeysFromUrl];
    let queryParamsLiteralKnown = !uncertainOptions(configArg) && !urlRes.rawUrl.split("?")[1]?.includes("{}");
    let hasRequestBody = false;
    let requestBodyInline = false;
    let requestBodyKeys: RequestFieldEvidence[] = [];

    if (dataArg) {
      hasRequestBody = true;
      const extracted = extractBodyKeys(sourceFile, dataArg);
      requestBodyInline = extracted.inline;
      requestBodyKeys = extracted.keys;
    }

    if (configArg && ts.isObjectLiteralExpression(configArg)) {
      const headersExpr = findObjectProperty(configArg, "headers");
      if (headersExpr) {
        headerKeys.push(...extractObjectLiteralKeys(sourceFile, headersExpr).keys.map((k) => k.key.toLowerCase()));
      }
      const paramsExpr = findObjectProperty(configArg, "params");
      if (paramsExpr) {
        const extracted = extractObjectLiteralKeys(sourceFile, paramsExpr);
        queryParamsLiteralKnown &&= extracted.inline;
        queryParamKeys.push(...extracted.keys.map((k) => k.key));
      }
      const dataExpr = findObjectProperty(configArg, "data");
      if (dataExpr && !hasRequestBody) {
        hasRequestBody = true;
        const extracted = extractBodyKeys(sourceFile, dataExpr);
        requestBodyInline = extracted.inline;
        requestBodyKeys = extracted.keys;
      }
    }

    const resp = analyzeResponseBinding(bindings, sourceFile, node, "axios");
    calls.push({
      file: relativePath,
      ...getLineColSnippet(sourceFile, node),
      matchKind: "axios",
      method,
      rawUrl: urlRes.rawUrl,
      normalizedPath: urlRes.normalizedPath,
      queryParamKeys: [...new Set(queryParamKeys)],
      queryParamsLiteralKnown: queryParamsLiteralKnown && !urlRes.rawUrl.split("?")[1]?.includes("{}"),
      headerKeys,
      hasRequestBody,
      requestBodyInline,
      requestBodyKeys,
      responseReads: resp.reads,
      responseBodyBound: resp.bodyBound,
      checksResponseStatus: resp.checksStatus
    });
  }

  function processWrapperCall(node: ts.CallExpression, pattern: WrapperPattern): void {
    wrapperCount += 1;
    let method: HttpMethod | undefined = pattern.method;
    let urlArg: ts.Expression | undefined =
      pattern.urlArgIndex !== undefined ? node.arguments[pattern.urlArgIndex] : undefined;
    let bodyArg: ts.Expression | undefined =
      pattern.bodyArgIndex !== undefined ? node.arguments[pattern.bodyArgIndex] : undefined;
    const optionsArg: ts.Expression | undefined =
      pattern.optionsArgIndex !== undefined ? node.arguments[pattern.optionsArgIndex] : undefined;

    if (pattern.methodArgIndex !== undefined) {
      method = extractMethodFromExpr(node.arguments[pattern.methodArgIndex], bindings) ?? method;
    }

    let queryParamKeys: string[] = [];
    let queryParamsLiteralKnown = true;
    const headerKeys: string[] = [];

    if (optionsArg && ts.isObjectLiteralExpression(optionsArg)) {
      if (!method) {
        method = extractMethodFromExpr(findObjectProperty(optionsArg, "method"), bindings);
      }
      if (!urlArg) {
        urlArg = findObjectProperty(optionsArg, "url") ?? findObjectProperty(optionsArg, "path");
      }
      if (!bodyArg) {
        bodyArg = findObjectProperty(optionsArg, "data") ?? findObjectProperty(optionsArg, "body");
      }
      const paramsExpr = findObjectProperty(optionsArg, "params");
      if (paramsExpr) {
        const extracted = extractObjectLiteralKeys(sourceFile, paramsExpr);
        queryParamsLiteralKnown &&= extracted.inline;
        queryParamKeys = extracted.keys.map((k) => k.key);
      }
      const headersExpr = findObjectProperty(optionsArg, "headers");
      if (headersExpr) {
        headerKeys.push(...extractObjectLiteralKeys(sourceFile, headersExpr).keys.map((k) => k.key.toLowerCase()));
      }
    }

    if (!method && (uncertainOptions(optionsArg) || pattern.methodArgIndex !== undefined ||
        (optionsArg && ts.isObjectLiteralExpression(optionsArg) && findObjectProperty(optionsArg, "method")))) {
      recordUnresolved(node, "wrapper", "UNKNOWN", "Dynamic or unsupported wrapper method.");
      return;
    }
    if (!method) {
      method = "GET";
    }

    if (!urlArg) {
      recordUnresolved(node, "wrapper", method, `Wrapper "${pattern.callee}" call has no URL argument.`);
      return;
    }

    const urlRes = resolveUrlExpression(urlArg, bindings, config.baseUrls, pattern.baseUrl);
    if (urlRes.outsideBase) return;
    if (!urlRes.resolved) {
      recordUnresolved(node, "wrapper", method, urlRes.reason ?? "Unresolved wrapper URL.");
      return;
    }

    let hasRequestBody = false;
    let requestBodyInline = false;
    let requestBodyKeys: RequestFieldEvidence[] = [];
    if (bodyArg) {
      hasRequestBody = true;
      const extracted = extractBodyKeys(sourceFile, bodyArg);
      requestBodyInline = extracted.inline;
      requestBodyKeys = extracted.keys;
    }

    const resp = analyzeResponseBinding(bindings, sourceFile, node, "wrapper");
    calls.push({
      file: relativePath,
      ...getLineColSnippet(sourceFile, node),
      matchKind: "wrapper",
      method,
      rawUrl: urlRes.rawUrl,
      normalizedPath: urlRes.normalizedPath,
      queryParamKeys: [...new Set([...urlRes.queryKeysFromUrl, ...queryParamKeys])],
      queryParamsLiteralKnown: queryParamsLiteralKnown && !urlRes.rawUrl.split("?")[1]?.includes("{}"),
      headerKeys,
      hasRequestBody,
      requestBodyInline,
      requestBodyKeys,
      responseReads: resp.reads,
      responseBodyBound: resp.bodyBound,
      checksResponseStatus: resp.checksStatus,
      wrapperCallee: pattern.callee
    });
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression);
      if (callee) {
        // 1. User-configured wrapper patterns take precedence.
        const wrapper = matchWrapperPattern(callee, config.wrapperPatterns);
        if (wrapper) {
          processWrapperCall(node, wrapper);
        } else if (
          (callee === "fetch" && !bindings.getSymbolAtLocation(node.expression)) ||
          callee === "window.fetch" ||
          callee === "globalThis.fetch"
        ) {
          processFetchCall(node);
        } else if (callee === "axios" || callee === "axios.request" ||
            (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "request" &&
             axiosInstance(node.expression.expression, bindings))) {
          const cfg = node.arguments[0];
          if (cfg && ts.isObjectLiteralExpression(cfg) && !uncertainOptions(cfg)) {
            const methodExpr = findObjectProperty(cfg, "method");
            const method = methodExpr ? extractMethodFromExpr(methodExpr, bindings) : "GET";
            const urlArg = findObjectProperty(cfg, "url");
            if (method) processAxiosCall(node, method, urlArg, undefined, cfg);
            else recordUnresolved(node, "axios", "UNKNOWN", "Dynamic or unsupported axios method.");
          } else {
            recordUnresolved(node, "axios", "UNKNOWN", "Dynamic axios configuration object.");
          }
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const objName = getCalleeName(node.expression.expression);
          const methodName = node.expression.name.text.toLowerCase();
          if (objName && AXIOS_METHODS.has(methodName)) {
            if (objName === "axios" || axiosInstance(node.expression.expression, bindings)) {
              const httpMethod = methodName.toUpperCase() as HttpMethod;
              const isBodyMethod =
                httpMethod === "POST" || httpMethod === "PUT" || httpMethod === "PATCH";
              const urlArg = node.arguments[0];
              const dataArg = isBodyMethod ? node.arguments[1] : undefined;
              const cfgArg = isBodyMethod ? node.arguments[2] : node.arguments[1];
              processAxiosCall(
                node,
                httpMethod,
                urlArg,
                dataArg,
                cfgArg
              );
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return { calls, unresolved, wrapperCount };
}

export function scanConsumerDirectory(
  consumerDir: string | undefined,
  config: SchemaSutureConfig
): ScanResult {
  if (!consumerDir) {
    return {
      calls: [],
      coverage: {
        filesScanned: 0,
        filesSkipped: 0,
        skipReasons: {},
        callsFound: 0,
        resolvedCallsFound: 0,
        dynamicCallsFound: 0,
        wrapperCallsFound: 0,
        unresolvedCalls: [],
        truncated: false,
        limits: {
          maxFiles: config.maxFiles,
          maxFileSizeBytes: config.maxFileSizeBytes,
          maxScanMs: config.maxScanMs
        },
        limitations: [...DEFAULT_LIMITATIONS]
      }
    };
  }

  const startTime = Date.now();
  const walk = walkConsumerDirectory(consumerDir, {
    maxFiles: config.maxFiles,
    maxFileSizeBytes: config.maxFileSizeBytes,
    maxScanMs: config.maxScanMs,
    ignorePaths: config.ignorePaths
  });

  const calls: ScannedCall[] = [];
  const unresolvedCalls: UnresolvedCallRecord[] = [];
  let filesScanned = 0;
  let wrapperCallsFound = 0;
  let truncated = walk.truncated;
  let truncationReason = walk.truncationReason;

  for (const file of walk.files) {
    if (Date.now() - startTime > config.maxScanMs) {
      truncated = true;
      truncationReason = `Scan time limit (${config.maxScanMs} ms) exceeded during AST analysis.`;
      break;
    }

    let content: string;
    let fd: number | undefined;
    try {
      // Open the walked inode, then verify identity before reading any bytes.
      fd = openSync(file.absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.dev !== file.device || stat.ino !== file.inode ||
          stat.size > config.maxFileSizeBytes || realpathSync(file.absolutePath) !== file.absolutePath) {
        throw new Error("Changed scan target");
      }
      const buffer = Buffer.alloc(stat.size);
      let used = 0;
      while (used < buffer.length) {
        const count = readSync(fd, buffer, used, buffer.length - used, null);
        if (count === 0) break;
        used += count;
      }
      if (used !== stat.size || fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error("Changed source file");
      content = buffer.toString("utf8", 0, used);
    } catch {
      walk.filesSkipped++;
      const reason = "unreadable-or-changed-file";
      walk.skipReasons[reason] = (walk.skipReasons[reason] ?? 0) + 1;
      continue;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }

    filesScanned += 1;
    const fileResult = scanSourceFile(file.relativePath, content, config);
    calls.push(...fileResult.calls);
    unresolvedCalls.push(...fileResult.unresolved);
    wrapperCallsFound += fileResult.wrapperCount;
  }

  calls.sort((a, b) => {
    const byFile = a.file.localeCompare(b.file);
    if (byFile !== 0) return byFile;
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });

  unresolvedCalls.sort((a, b) => {
    const byFile = a.file.localeCompare(b.file);
    if (byFile !== 0) return byFile;
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });

  return {
    calls,
    coverage: {
      consumerDir,
      filesScanned,
      filesSkipped: walk.filesSkipped,
      skipReasons: walk.skipReasons,
      callsFound: calls.length + unresolvedCalls.length,
      resolvedCallsFound: calls.length,
      dynamicCallsFound: unresolvedCalls.length,
      wrapperCallsFound,
      unresolvedCalls,
      truncated,
      truncationReason,
      limits: {
        maxFiles: config.maxFiles,
        maxFileSizeBytes: config.maxFileSizeBytes,
        maxScanMs: config.maxScanMs
      },
      limitations: [...DEFAULT_LIMITATIONS]
    }
  };
}
