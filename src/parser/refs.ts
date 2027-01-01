import { SchemaSutureError } from "../errors.js";
import type { UnsupportedRecord } from "../types.js";

export interface RefResolverOptions {
  maxDepth: number;
  maxExpansions: number;
  source: "baseline" | "proposed";
}

export interface RefResolutionResult {
  value: unknown;
  pointer: string;
  resolved: boolean;
  activeRefs?: Set<string>;
  unsupported?: UnsupportedRecord | undefined;
}

export function escapeJsonPointer(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function unescapeJsonPointer(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

export function joinJsonPointer(base: string, segment: string): string {
  const escaped = escapeJsonPointer(segment);
  if (!base || base === "/") {
    return `/${escaped}`;
  }
  return `${base}/${escaped}`;
}

export function isRemoteOrExternalRef(ref: string): boolean {
  return !ref.startsWith("#/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class LocalRefResolver {
  private readonly root: Record<string, unknown>;
  private readonly maxDepth: number;
  private readonly maxExpansions: number;
  private readonly source: "baseline" | "proposed";
  private expansions = 0;

  constructor(root: Record<string, unknown>, options: RefResolverOptions) {
    this.root = root;
    this.maxDepth = options.maxDepth;
    this.maxExpansions = options.maxExpansions;
    this.source = options.source;
  }

  public getPointer(pointer: string): { found: boolean; value: unknown } {
    if (!pointer.startsWith("#/")) {
      return { found: false, value: undefined };
    }
    const parts = pointer
      .slice(2)
      .split("/")
      .map((raw) => {
        try {
          return unescapeJsonPointer(decodeURIComponent(raw));
        } catch {
          return unescapeJsonPointer(raw);
        }
      });

    let current: unknown = this.root;
    for (const part of parts) {
      if (Array.isArray(current)) {
        const index = Number(part);
        if (!Number.isInteger(index) || index < 0 || index >= current.length) {
          return { found: false, value: undefined };
        }
        current = current[index];
      } else if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, part)) {
        current = current[part];
      } else {
        return { found: false, value: undefined };
      }
    }
    return { found: true, value: current };
  }

  /**
   * Resolves a local `#/...` $ref chain safely with cycle detection and bounded depth/expansions.
   * Throws SchemaSutureError on cyclic/missing/malformed local refs; returns unsupported record
   * for remote/external refs so they are never fetched and never silently ignored.
   */
  public resolveIfRef(
    node: unknown,
    atPointer: string,
    activeStack: Set<string> = new Set(),
    depth = 0,
    schema = false
  ): RefResolutionResult {
    if (!isRecord(node) || typeof node["$ref"] !== "string") {
      return { value: node, pointer: atPointer, resolved: true, activeRefs: activeStack };
    }

    const ref = node["$ref"];
    if (ref === "#") {
      throw new SchemaSutureError(
        "CYCLIC_REF",
        `Self-referential root $ref "#" detected at ${atPointer} (${this.source}).`
      );
    }

    if (isRemoteOrExternalRef(ref)) {
      return {
        value: undefined,
        pointer: atPointer,
        resolved: false,
        unsupported: {
          kind: "external-ref",
          source: this.source,
          pointer: atPointer,
          message: `External or remote $ref "${ref}" is not fetched or resolved by SchemaSuture.`,
          severity: "warning"
        }
      };
    }

    if (depth >= this.maxDepth) {
      throw new SchemaSutureError(
        "REF_DEPTH_EXCEEDED",
        `Exceeded maximum $ref resolution depth (${this.maxDepth}) at ${atPointer} (${this.source}) following "${ref}".`
      );
    }

    if (activeStack.has(ref)) {
      return {
        value: undefined,
        pointer: atPointer,
        resolved: false,
        unsupported: {
          kind: "cyclic-ref",
          source: this.source,
          pointer: atPointer,
          message: `Cyclic $ref detected at ${atPointer} targeting "${ref}". Recursive schema branch was bounded and skipped.`,
          severity: "warning"
        }
      };
    }

    this.expansions += 1;
    if (this.expansions > this.maxExpansions) {
      throw new SchemaSutureError(
        "REF_EXPANSION_LIMIT",
        `Exceeded maximum $ref expansion count (${this.maxExpansions}) while resolving "${ref}" at ${atPointer} (${this.source}).`
      );
    }

    const lookup = this.getPointer(ref);
    if (!lookup.found) {
      throw new SchemaSutureError(
        "MISSING_REF",
        `Unresolved local $ref "${ref}" at ${atPointer} (${this.source}).`,
        "Verify the JSON pointer path exists in the same OpenAPI document."
      );
    }

    const nextStack = new Set(activeStack);
    nextStack.add(ref);

    // OpenAPI 3.1 allows sibling keywords like description/nullable alongside $ref.
    const inner = this.resolveIfRef(lookup.value, ref.slice(1), nextStack, depth + 1, schema);
    if (!inner.resolved) {
      return inner;
    }

    const hasSiblings = schema && String(this.root["openapi"]).startsWith("3.1.") && Object.keys(node).some((k) => k !== "$ref");
    if (hasSiblings && isRecord(inner.value)) {
      const siblings = Object.fromEntries(Object.entries(node).filter(([key]) => key !== "$ref"));
      const target = inner.value;
      const overlap = Object.keys(siblings).find(k => Object.hasOwn(target, k) &&
        !["required", "title", "description", "examples", "default"].includes(k));
      if (overlap) {
        return { value: undefined, resolved: false, pointer: atPointer, unsupported: {
          kind: "ref-sibling-intersection", source: this.source, pointer: atPointer, severity: "warning",
          message: `Both the schema and its reference constrain "${overlap}". Their intersection requires manual review.`
        } };
      }
      const merged = { ...target, ...siblings };
      if (Array.isArray(inner.value["required"]) && Array.isArray(siblings["required"])) {
        merged["required"] = [...new Set([...inner.value["required"] as unknown[], ...siblings["required"] as unknown[]])];
      }
      return { ...inner, value: merged, pointer: atPointer };
    }

    return inner;
  }

  /**
   * Like resolveIfRef, but also returns the ref string if the input node was a local $ref
   * so schema recursion can track active cycles.
   */
  public getRefTarget(node: unknown): string | undefined {
    if (isRecord(node) && typeof node["$ref"] === "string" && !isRemoteOrExternalRef(node["$ref"])) {
      return node["$ref"];
    }
    return undefined;
  }
}
