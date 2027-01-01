import { SchemaSutureError } from "../errors.js";
import type { HttpMethod, UnsupportedRecord } from "../types.js";
import type { LoadedSpecDocument } from "./loader.js";
import { LocalRefResolver, joinJsonPointer } from "./refs.js";

const HTTP_METHODS: readonly HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "TRACE"
];

export interface NormalizedSchema {
  pointer: string;
  types: string[];
  nullable: boolean;
  enumValues?: unknown[] | undefined;
  constValue?: { set: true; value: unknown } | undefined;
  properties: Record<string, NormalizedSchema>;
  required: string[];
  items?: NormalizedSchema | undefined;
  additionalProperties?: boolean | "schema" | undefined;
  minLength?: number | undefined;
  maxLength?: number | undefined;
  minimum?: number | undefined;
  maximum?: number | undefined;
  exclusiveMinimum?: number | undefined;
  exclusiveMaximum?: number | undefined;
  minItems?: number | undefined;
  maxItems?: number | undefined;
  pattern?: string | undefined;
  format?: string | undefined;
  multipleOf?: number | undefined;
  uniqueItems?: boolean | undefined;
  deprecated?: boolean | undefined;
  hasDefault?: boolean | undefined;
  defaultValue?: unknown;
  readOnly?: boolean | undefined;
  writeOnly?: boolean | undefined;
  opaque?: boolean | undefined;
}

export interface NormalizedParam {
  name: string;
  in: "query" | "path" | "header" | "cookie";
  required: boolean;
  style?: string | undefined;
  deprecated?: boolean | undefined;
  schema?: NormalizedSchema | undefined;
  pointer: string;
}

export interface NormalizedMediaType {
  mediaType: string;
  schema?: NormalizedSchema | undefined;
  pointer: string;
}

export interface NormalizedRequestBody {
  required: boolean;
  content: Record<string, NormalizedMediaType>;
  pointer: string;
}

export interface NormalizedResponse {
  statusCode: string;
  description?: string | undefined;
  content: Record<string, NormalizedMediaType>;
  headers: Record<string, NormalizedParam>;
  pointer: string;
}

export interface NormalizedOperation {
  method: HttpMethod;
  path: string;
  normalizedPath: string;
  operationId?: string | undefined;
  deprecated?: boolean | undefined;
  parameters: NormalizedParam[];
  requestBody?: NormalizedRequestBody | undefined;
  responses: Record<string, NormalizedResponse>;
  pointer: string;
}

export interface NormalizedSpec {
  displayPath: string;
  openApiVersion: string;
  operations: Record<string, NormalizedOperation>;
  unsupported: UnsupportedRecord[];
}

export function normalizePathTemplate(pathTemplate: string): string {
  const withoutTrailing =
    pathTemplate.length > 1 && pathTemplate.endsWith("/")
      ? pathTemplate.slice(0, -1)
      : pathTemplate;
  return withoutTrailing.replaceAll(/\{[^}/]+\}/g, "{}");
}

export function operationKey(method: HttpMethod, path: string): string {
  return `${method} ${path}`;
}

function dictionary<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isJsonLikeMediaType(mediaType: string): boolean {
  const lower = mediaType.toLowerCase().split(";")[0]?.trim() ?? "";
  return lower === "application/json" || lower.endsWith("+json");
}

interface NormalizeContext {
  resolver: LocalRefResolver;
  source: "baseline" | "proposed";
  isOpenApi31: boolean;
  unsupported: UnsupportedRecord[];
  seenUnsupported: Set<string>;
}

function recordUnsupported(
  ctx: NormalizeContext,
  kind: string,
  pointer: string,
  message: string
): void {
  const key = `${kind}:${ctx.source}:${pointer}:${message}`;
  if (ctx.seenUnsupported.has(key)) {
    return;
  }
  ctx.seenUnsupported.add(key);
  ctx.unsupported.push({
    kind,
    source: ctx.source,
    pointer,
    message,
    severity: "warning"
  });
}

function normalizeSchema(
  ctx: NormalizeContext,
  rawNode: unknown,
  pointer: string,
  activeRefs: Set<string>,
  depth: number
): NormalizedSchema {
  if (depth > 32) {
    recordUnsupported(
      ctx,
      "schema-depth-limit",
      pointer,
      "Schema nesting exceeded depth 32; nested members were not analyzed."
    );
    return {
      pointer,
      types: [],
      nullable: false,
      properties: dictionary<NormalizedSchema>(),
      required: [],
      opaque: true
    };
  }

  const res = ctx.resolver.resolveIfRef(rawNode, pointer, activeRefs, 0, true);
  if (res.unsupported) {
    recordUnsupported(ctx, res.unsupported.kind, res.unsupported.pointer, res.unsupported.message);
    return {
      pointer,
      types: [],
      nullable: false,
      properties: dictionary<NormalizedSchema>(),
      required: [],
      opaque: true
    };
  }

  if (typeof res.value === "boolean") {
    if (!res.value) recordUnsupported(ctx, "schema-false", pointer, "Boolean false schema excludes all values and requires manual comparison.");
    return {
      pointer,
      types: [],
      nullable: false,
      properties: dictionary<NormalizedSchema>(),
      required: [],
      opaque: !res.value
    };
  }

  if (!isRecord(res.value)) {
    return {
      pointer,
      types: [],
      nullable: false,
      properties: dictionary<NormalizedSchema>(),
      required: []
    };
  }

  const obj = res.value;
  const nextActiveRefs = res.activeRefs ?? activeRefs;

  // A single allOf with only annotations has exactly the branch's validation constraints.
  if (Array.isArray(obj["allOf"]) && obj["allOf"].length === 1 &&
      Object.keys(obj).every(k => ["allOf", "description", "title", "example", "examples"].includes(k))) {
    return normalizeSchema(ctx, obj["allOf"][0], joinJsonPointer(joinJsonPointer(pointer, "allOf"), "0"), nextActiveRefs, depth + 1);
  }

  // Flag unsupported JSON Schema / OpenAPI composition constructs instead of silently passing.
  for (const keyword of ["oneOf", "anyOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas", "patternProperties", "prefixItems", "discriminator"] as const) {
    if (obj[keyword] !== undefined) {
      recordUnsupported(
        ctx,
        `schema-${keyword}`,
        joinJsonPointer(pointer, keyword),
        `Schema construct "${keyword}" is not fully analyzed by SchemaSuture and requires manual review.`
      );
    }
  }

  let types: string[] = [];
  let nullable = false;

  if (typeof obj["type"] === "string") {
    if (obj["type"] === "null") {
      nullable = true;
    } else {
      types = [obj["type"]];
    }
  } else if (Array.isArray(obj["type"])) {
    for (const item of obj["type"]) {
      if (item === "null") {
        nullable = true;
      } else if (typeof item === "string") {
        types.push(item);
      }
    }
    types.sort();
  }

  if (nullable && types.length === 0) types = ["null"];

  // OpenAPI 3.0 nullable: true
  if (!ctx.isOpenApi31 && obj["nullable"] === true && typeof obj["type"] === "string") {
    nullable = true;
  }

  const properties: Record<string, NormalizedSchema> = dictionary();
  const requiredSet = new Set<string>();

  if (Array.isArray(obj["required"])) {
    for (const req of obj["required"]) {
      if (typeof req === "string") {
        requiredSet.add(req);
      }
    }
  }

  if (isRecord(obj["properties"])) {
    for (const propName of Object.keys(obj["properties"]).sort()) {
      properties[propName] = normalizeSchema(
        ctx,
        obj["properties"][propName],
        joinJsonPointer(joinJsonPointer(pointer, "properties"), propName),
        nextActiveRefs,
        depth + 1
      );
    }
  }

  // Support simple object allOf merges cleanly; flag non-object or conflicting allOf entries.
  if (Array.isArray(obj["allOf"])) {
    const allOfPointer = joinJsonPointer(pointer, "allOf");
    for (let i = 0; i < obj["allOf"].length; i++) {
      const subPointer = joinJsonPointer(allOfPointer, String(i));
      const sub = normalizeSchema(ctx, obj["allOf"][i], subPointer, nextActiveRefs, depth + 1);
      if (sub.opaque) {
        recordUnsupported(
          ctx,
          "schema-allOf-complex",
          subPointer,
          `allOf branch #${i} could not be statically merged.`
        );
        continue;
      }
      if (Object.entries(sub).some(([key, value]) =>
        value !== undefined && value !== false && !["pointer", "types", "properties", "required"].includes(key))) {
        recordUnsupported(ctx, "schema-allOf-complex", subPointer,
          "Only object properties, required names and types are merged across multiple allOf branches.");
      }
      if (sub.types.length > 0 && types.length === 0) {
        types = [...sub.types];
      } else if (sub.types.length > 0 && sub.types.some((t) => !types.includes(t))) {
        recordUnsupported(
          ctx,
          "schema-allOf-conflict",
          subPointer,
          `allOf branch #${i} declares conflicting types (${sub.types.join("|")} vs ${types.join("|")}).`
        );
      }
      if (sub.nullable) {
        nullable = true;
      }
      for (const req of sub.required) {
        requiredSet.add(req);
      }
      for (const [k, v] of Object.entries(sub.properties)) {
        if (properties[k] === undefined) {
          properties[k] = v;
        } else {
          // Record overlapping property merge so user knows we didn't deep-intersect constraints.
          recordUnsupported(
            ctx,
            "schema-allOf-override",
            subPointer,
            `allOf branch #${i} overrides property "${k}"; deep intersection is not evaluated.`
          );
        }
      }
    }
  }

  if (types.length === 0 && Object.keys(properties).length > 0) {
    types = ["object"];
  }

  // Normalize exclusiveMinimum / exclusiveMaximum across OpenAPI 3.0 (boolean) and 3.1 (number)
  let minimum = asNumber(obj["minimum"]);
  let exclusiveMinimum = asNumber(obj["exclusiveMinimum"]);
  if (obj["exclusiveMinimum"] === true && minimum !== undefined) {
    exclusiveMinimum = minimum;
    minimum = undefined;
  }

  let maximum = asNumber(obj["maximum"]);
  let exclusiveMaximum = asNumber(obj["exclusiveMaximum"]);
  if (obj["exclusiveMaximum"] === true && maximum !== undefined) {
    exclusiveMaximum = maximum;
    maximum = undefined;
  }

  let additionalProperties: boolean | "schema" | undefined;
  if (typeof obj["additionalProperties"] === "boolean") {
    additionalProperties = obj["additionalProperties"];
  } else if (isRecord(obj["additionalProperties"])) {
    additionalProperties = "schema";
    recordUnsupported(
      ctx,
      "schema-additionalProperties-object",
      joinJsonPointer(pointer, "additionalProperties"),
      "Schema-valued additionalProperties is not deeply diffed; only boolean openness is tracked."
    );
  }

  let items: NormalizedSchema | undefined;
  if (obj["items"] !== undefined) {
    items = normalizeSchema(
      ctx,
      obj["items"],
      joinJsonPointer(pointer, "items"),
      nextActiveRefs,
      depth + 1
    );
  }

  const enumValues: unknown[] | undefined = Array.isArray(obj["enum"])
    ? (obj["enum"] as unknown[]).slice()
    : undefined;
  const constValue = Object.prototype.hasOwnProperty.call(obj, "const")
    ? { set: true as const, value: obj["const"] }
    : undefined;

  const hasDefault = Object.prototype.hasOwnProperty.call(obj, "default");

  return {
    pointer,
    types,
    nullable,
    enumValues,
    constValue,
    properties,
    required: [...requiredSet].sort(),
    items,
    additionalProperties,
    readOnly: obj["readOnly"] === true,
    writeOnly: obj["writeOnly"] === true,
    minLength: asNumber(obj["minLength"]),
    maxLength: asNumber(obj["maxLength"]),
    minimum,
    maximum,
    exclusiveMinimum,
    exclusiveMaximum,
    minItems: asNumber(obj["minItems"]),
    maxItems: asNumber(obj["maxItems"]),
    pattern: asString(obj["pattern"]),
    format: asString(obj["format"]),
    multipleOf: asNumber(obj["multipleOf"]),
    uniqueItems: typeof obj["uniqueItems"] === "boolean" ? obj["uniqueItems"] : undefined,
    deprecated: obj["deprecated"] === true ? true : undefined,
    hasDefault,
    defaultValue: hasDefault ? obj["default"] : undefined
  };
}

function normalizeParameter(
  ctx: NormalizeContext,
  rawParam: unknown,
  pointer: string
): NormalizedParam | undefined {
  const res = ctx.resolver.resolveIfRef(rawParam, pointer);
  if (res.unsupported) {
    recordUnsupported(ctx, res.unsupported.kind, res.unsupported.pointer, res.unsupported.message);
    return undefined;
  }
  if (!isRecord(res.value)) {
    return undefined;
  }
  const obj = res.value;
  const name = asString(obj["name"]);
  const paramIn = asString(obj["in"]);
  if (
    !name ||
    (paramIn !== "query" && paramIn !== "path" && paramIn !== "header" && paramIn !== "cookie")
  ) {
    recordUnsupported(
      ctx,
      "invalid-parameter",
      pointer,
      `Parameter at ${pointer} is missing a valid name or "in" location.`
    );
    return undefined;
  }

  const required = paramIn === "path" ? true : obj["required"] === true;
  const schema =
    obj["schema"] !== undefined
      ? normalizeSchema(ctx, obj["schema"], joinJsonPointer(pointer, "schema"), new Set(), 0)
      : undefined;

  if (obj["content"] !== undefined) {
    recordUnsupported(
      ctx,
      "parameter-content",
      joinJsonPointer(pointer, "content"),
      `Parameter "${name}" uses "content" serialization, which is not analyzed.`
    );
  }

  return {
    name,
    in: paramIn,
    required,
    style: asString(obj["style"]),
    deprecated: obj["deprecated"] === true ? true : undefined,
    schema,
    pointer
  };
}

function normalizeContent(
  ctx: NormalizeContext,
  rawContent: unknown,
  pointer: string
): Record<string, NormalizedMediaType> {
  const result: Record<string, NormalizedMediaType> = dictionary();
  if (!isRecord(rawContent)) {
    return result;
  }

  for (const mediaType of Object.keys(rawContent).sort()) {
    const mediaPointer = joinJsonPointer(pointer, mediaType);
    const mediaObj = rawContent[mediaType];
    if (!isRecord(mediaObj)) {
      continue;
    }

    if (!isJsonLikeMediaType(mediaType)) {
      recordUnsupported(
        ctx,
        "non-json-media-type",
        mediaPointer,
        `Media type "${mediaType}" is tracked for presence/removal, but its payload schema is not deeply analyzed.`
      );
      result[mediaType] = { mediaType, pointer: mediaPointer };
      continue;
    }

    const schema =
      mediaObj["schema"] !== undefined
        ? normalizeSchema(
            ctx,
            mediaObj["schema"],
            joinJsonPointer(mediaPointer, "schema"),
            new Set(),
            0
          )
        : undefined;

    result[mediaType] = {
      mediaType,
      schema,
      pointer: mediaPointer
    };
  }

  return result;
}

export function normalizeSpec(
  doc: LoadedSpecDocument,
  source: "baseline" | "proposed",
  options: { maxRefDepth: number; maxRefExpansions: number }
): NormalizedSpec {
  const resolver = new LocalRefResolver(doc.raw, {
    maxDepth: options.maxRefDepth,
    maxExpansions: options.maxRefExpansions,
    source
  });

  const ctx: NormalizeContext = {
    resolver,
    source,
    isOpenApi31: doc.openApiVersion.startsWith("3.1"),
    unsupported: [],
    seenUnsupported: new Set()
  };

  if (doc.raw["webhooks"] !== undefined) {
    recordUnsupported(
      ctx,
      "webhooks",
      "/webhooks",
      "OpenAPI webhooks are not compared by SchemaSuture."
    );
  }

  const operations: Record<string, NormalizedOperation> = dictionary();
  const paths = isRecord(doc.raw["paths"]) ? doc.raw["paths"] : {};

  for (const pathKey of Object.keys(paths).sort()) {
    const pathPointer = joinJsonPointer("/paths", pathKey);
    const pathRes = ctx.resolver.resolveIfRef(paths[pathKey], pathPointer);
    if (pathRes.unsupported) {
      recordUnsupported(
        ctx,
        pathRes.unsupported.kind,
        pathRes.unsupported.pointer,
        pathRes.unsupported.message
      );
      continue;
    }
    if (!isRecord(pathRes.value)) {
      continue;
    }
    const pathItem = pathRes.value;

    // Collect path-item-level parameters to merge into each operation (operation overrides same name+in).
    const pathLevelParams: NormalizedParam[] = [];
    if (Array.isArray(pathItem["parameters"])) {
      for (let i = 0; i < pathItem["parameters"].length; i++) {
        const param = normalizeParameter(
          ctx,
          pathItem["parameters"][i],
          joinJsonPointer(joinJsonPointer(pathPointer, "parameters"), String(i))
        );
        if (param) {
          pathLevelParams.push(param);
        }
      }
    }

    for (const method of HTTP_METHODS) {
      const lowerMethod = method.toLowerCase();
      const rawOp = pathItem[lowerMethod];
      if (rawOp === undefined) continue;
      if (!isRecord(rawOp)) {
        throw new SchemaSutureError("INVALID_OPENAPI", `Expected an operation object at ${pathPointer}/${lowerMethod}.`);
      }

      const opPointer = joinJsonPointer(pathPointer, lowerMethod);

      if (rawOp["callbacks"] !== undefined) {
        recordUnsupported(
          ctx,
          "callbacks",
          joinJsonPointer(opPointer, "callbacks"),
          `Callbacks on ${method} ${pathKey} are not compared.`
        );
      }

      // Merge parameters: operation parameters override path-level parameters with same name & location.
      const paramMap = new Map<string, NormalizedParam>();
      for (const p of pathLevelParams) {
        paramMap.set(`${p.in}:${p.name}`, p);
      }
      if (Array.isArray(rawOp["parameters"])) {
        for (let i = 0; i < rawOp["parameters"].length; i++) {
          const p = normalizeParameter(
            ctx,
            rawOp["parameters"][i],
            joinJsonPointer(joinJsonPointer(opPointer, "parameters"), String(i))
          );
          if (p) {
            paramMap.set(`${p.in}:${p.name}`, p);
          }
        }
      }

      const parameters = [...paramMap.values()].sort((a, b) => {
        const byName = a.name.localeCompare(b.name);
        return byName !== 0 ? byName : a.in.localeCompare(b.in);
      });

      let requestBody: NormalizedRequestBody | undefined;
      if (rawOp["requestBody"] !== undefined) {
        const rbPointer = joinJsonPointer(opPointer, "requestBody");
        const rbRes = ctx.resolver.resolveIfRef(rawOp["requestBody"], rbPointer);
        if (rbRes.unsupported) {
          recordUnsupported(
            ctx,
            rbRes.unsupported.kind,
            rbRes.unsupported.pointer,
            rbRes.unsupported.message
          );
        } else if (isRecord(rbRes.value)) {
          requestBody = {
            required: rbRes.value["required"] === true,
            content: normalizeContent(
              ctx,
              rbRes.value["content"],
              joinJsonPointer(rbPointer, "content")
            ),
            pointer: rbPointer
          };
        }
      }

      const responses: Record<string, NormalizedResponse> = dictionary();
      if (isRecord(rawOp["responses"])) {
        const responsesPointer = joinJsonPointer(opPointer, "responses");
        for (const statusCode of Object.keys(rawOp["responses"]).sort()) {
          const respPointer = joinJsonPointer(responsesPointer, statusCode);
          const respRes = ctx.resolver.resolveIfRef(rawOp["responses"][statusCode], respPointer);
          if (respRes.unsupported) {
            recordUnsupported(
              ctx,
              respRes.unsupported.kind,
              respRes.unsupported.pointer,
              respRes.unsupported.message
            );
            continue;
          }
          if (!isRecord(respRes.value)) {
            continue;
          }

          const headers: Record<string, NormalizedParam> = dictionary();
          if (isRecord(respRes.value["headers"])) {
            const headersPointer = joinJsonPointer(respPointer, "headers");
            for (const headerName of Object.keys(respRes.value["headers"]).sort()) {
              const hPointer = joinJsonPointer(headersPointer, headerName);
              const hRes = ctx.resolver.resolveIfRef(
                respRes.value["headers"][headerName],
                hPointer
              );
              if (hRes.unsupported) {
                recordUnsupported(
                  ctx,
                  hRes.unsupported.kind,
                  hRes.unsupported.pointer,
                  hRes.unsupported.message
                );
                continue;
              }
              if (isRecord(hRes.value)) {
                headers[headerName.toLowerCase()] = {
                  name: headerName,
                  in: "header",
                  required: hRes.value["required"] === true,
                  schema:
                    hRes.value["schema"] !== undefined
                      ? normalizeSchema(
                          ctx,
                          hRes.value["schema"],
                          joinJsonPointer(hPointer, "schema"),
                          new Set(),
                          0
                        )
                      : undefined,
                  pointer: hPointer
                };
              }
            }
          }

          responses[statusCode] = {
            statusCode,
            description: asString(respRes.value["description"]),
            content: normalizeContent(
              ctx,
              respRes.value["content"],
              joinJsonPointer(respPointer, "content")
            ),
            headers,
            pointer: respPointer
          };
        }
      }

      const op: NormalizedOperation = {
        method,
        path: pathKey,
        normalizedPath: normalizePathTemplate(pathKey),
        operationId: asString(rawOp["operationId"]),
        deprecated: rawOp["deprecated"] === true ? true : undefined,
        parameters,
        requestBody,
        responses,
        pointer: opPointer
      };

      operations[operationKey(method, pathKey)] = op;
    }
  }

  return {
    displayPath: doc.displayPath,
    openApiVersion: doc.openApiVersion,
    operations,
    unsupported: ctx.unsupported
  };
}
