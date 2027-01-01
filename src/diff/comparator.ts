import { createHash } from "node:crypto";
import type {
  NormalizedOperation,
  NormalizedParam,
  NormalizedRequestBody,
  NormalizedResponse,
  NormalizedSchema,
  NormalizedSpec
} from "../parser/normalizer.js";
import type { ChangeRecord, Direction, HttpMethod, Severity } from "../types.js";

const SEVERITY_RANK: Record<Severity, number> = {
  breaking: 0,
  potential: 1,
  compatible: 2
};

function makeChangeId(parts: Array<string | undefined>): string {
  const key = parts.map((p) => p ?? "").join("|");
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 10).toUpperCase();
  return `SS-${digest}`;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(",")}}`;
}

function joinFieldPath(base: string | undefined, segment: string): string {
  if (!base) {
    return segment;
  }
  if (segment === "[]") {
    return `${base}[]`;
  }
  return `${base}.${segment}`;
}

interface EmitInput {
  ruleId: string;
  severity: Severity;
  method: HttpMethod | "*";
  path: string;
  operationId?: string | undefined;
  pointer: string;
  direction: Direction;
  location?: string | undefined;
  fieldPath?: string | undefined;
  parameterName?: string | undefined;
  parameterIn?: "query" | "path" | "header" | "cookie" | undefined;
  statusCode?: string | undefined;
  oldValue?: unknown;
  newValue?: unknown;
  summary: string;
  reason: string;
}

function emit(changes: ChangeRecord[], input: EmitInput): void {
  const id = makeChangeId([
    input.ruleId,
    input.method,
    input.path,
    input.direction,
    input.pointer,
    input.fieldPath,
    input.parameterName,
    input.statusCode,
    canonicalStringify(input.oldValue),
    canonicalStringify(input.newValue)
  ]);

  changes.push({
    id,
    ruleId: input.ruleId,
    severity: input.severity,
    method: input.method,
    path: input.path,
    operationId: input.operationId,
    pointer: input.pointer,
    direction: input.direction,
    location: input.location,
    fieldPath: input.fieldPath,
    parameterName: input.parameterName,
    parameterIn: input.parameterIn,
    statusCode: input.statusCode,
    oldValue: input.oldValue,
    newValue: input.newValue,
    summary: input.summary,
    reason: input.reason,
    impacts: []
  });
}

interface SchemaContext {
  method: HttpMethod;
  path: string;
  operationId?: string | undefined;
  direction: "request" | "response";
  location: string;
  fieldPath?: string | undefined;
  parameterName?: string | undefined;
  parameterIn?: "query" | "path" | "header" | "cookie" | undefined;
  statusCode?: string | undefined;
}

function sameTypeSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function isWideningNumeric(oldTypes: string[], newTypes: string[]): boolean {
  return (
    oldTypes.length === 1 &&
    oldTypes[0] === "integer" &&
    newTypes.length === 1 &&
    newTypes[0] === "number"
  );
}

function isNarrowingNumeric(oldTypes: string[], newTypes: string[]): boolean {
  return (
    oldTypes.length === 1 &&
    oldTypes[0] === "number" &&
    newTypes.length === 1 &&
    newTypes[0] === "integer"
  );
}

function formatSchemaTypes(types: string[], nullable: boolean): string {
  const base = types.length > 0 ? types.join(" | ") : "any";
  return nullable && !types.includes("null") ? `${base} | null` : base;
}

function compareBound(
  changes: ChangeRecord[],
  ctx: SchemaContext,
  pointer: string,
  keyword: string,
  kind: "lower" | "upper",
  oldVal: number | undefined,
  newVal: number | undefined,
  oldExclusive = false,
  newExclusive = false
): void {
  if (oldVal === newVal && oldExclusive === newExclusive) return;
  const tightened = newVal !== undefined && (oldVal === undefined ||
    (oldVal === newVal ? newExclusive : kind === "lower" ? newVal > oldVal : newVal < oldVal));
  const subject = ctx.fieldPath ? `field "${ctx.fieldPath}"` : ctx.location;
  const describe = (value: number | undefined, exclusive: boolean) =>
    value === undefined ? "none" : String(value) + (exclusive ? " (exclusive)" : "");
  emit(changes, {
    ...ctx, pointer: `${pointer}/${keyword}`,
    ruleId: tightened ? "schema-constraint-tightened" : "schema-constraint-relaxed",
    severity: ctx.direction === "request" ? (tightened ? "breaking" : "compatible")
                                          : (tightened ? "compatible" : "potential"),
    oldValue: oldVal, newValue: newVal,
    summary: `${keyword} ${tightened ? "tightened" : "relaxed"} on ${subject} (${describe(oldVal, oldExclusive)} -> ${describe(newVal, newExclusive)})`,
    reason: `The ${ctx.direction} schema ${tightened ? "excludes previously allowed" : "allows previously excluded"} values at this bound.`
  });
}

function numericBound(schema: NormalizedSchema, kind: "lower" | "upper") {
  const inclusive = kind === "lower" ? schema.minimum : schema.maximum;
  const exclusive = kind === "lower" ? schema.exclusiveMinimum : schema.exclusiveMaximum;
  if (exclusive !== undefined && (inclusive === undefined ||
      (kind === "lower" ? exclusive >= inclusive : exclusive <= inclusive))) {
    return { value: exclusive, exclusive: true };
  }
  return { value: inclusive, exclusive: false };
}

function compareSchemas(
  changes: ChangeRecord[],
  oldSchema: NormalizedSchema,
  newSchema: NormalizedSchema,
  ctx: SchemaContext,
  depth = 0
): void {
  if (depth > 32 || oldSchema.opaque || newSchema.opaque) {
    return;
  }

  const pointer = newSchema.pointer || oldSchema.pointer;
  const subject = ctx.fieldPath ? `field "${ctx.fieldPath}"` : ctx.location;

  // 1. Type changes
  if (oldSchema.types.length > 0 && newSchema.types.length > 0 && !sameTypeSet(oldSchema.types, newSchema.types)) {
    const oldLabel = formatSchemaTypes(oldSchema.types, oldSchema.nullable);
    const newLabel = formatSchemaTypes(newSchema.types, newSchema.nullable);

    if (isWideningNumeric(oldSchema.types, newSchema.types)) {
      emit(changes, {
        ruleId: "schema-type-widened",
        severity: ctx.direction === "request" ? "compatible" : "potential",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: oldSchema.types,
        newValue: newSchema.types,
        summary: `Type widened on ${subject} (${oldLabel} -> ${newLabel})`,
        reason:
          ctx.direction === "request"
            ? "Integers remain valid numbers in request payloads."
            : "Response changed from integer to number; consumers expecting integers may receive fractional values."
      });
    } else if (isNarrowingNumeric(oldSchema.types, newSchema.types)) {
      emit(changes, {
        ruleId: "schema-type-narrowed",
        severity: ctx.direction === "request" ? "breaking" : "compatible",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: oldSchema.types,
        newValue: newSchema.types,
        summary: `Type narrowed on ${subject} (${oldLabel} -> ${newLabel})`,
        reason:
          ctx.direction === "request"
            ? "Request previously accepted fractional numbers and now requires integers."
            : "Response narrowed from number to integer, which remains compatible with number consumers."
      });
    } else {
      const subset = (left: string[], right: string[]) =>
        left.every(t => right.includes(t) || (t === "integer" && right.includes("number")));
      const oldDomain = oldSchema.nullable ? [...oldSchema.types, "null"] : oldSchema.types;
      const newDomain = newSchema.nullable ? [...newSchema.types, "null"] : newSchema.types;
      const widens = subset(oldDomain, newDomain);
      const narrows = subset(newDomain, oldDomain);
      emit(changes, {
        ruleId: "schema-type-changed",
        severity: (ctx.direction === "request" ? widens : narrows) ? "compatible" : "breaking",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: oldSchema.types,
        newValue: newSchema.types,
        summary: `Type changed on ${subject} (${oldLabel} -> ${newLabel})`,
        reason: `Allowed ${ctx.direction} types changed from ${oldLabel} to ${newLabel}.`
      });
      // Don't emit noisy child property diffs when the fundamental type changed.
      if (!widens && !narrows) return;
    }
  } else if (oldSchema.types.length > 0 && newSchema.types.length === 0) {
    emit(changes, {
      ruleId: "schema-type-removed",
      severity: ctx.direction === "request" ? "compatible" : "potential",
      method: ctx.method,
      path: ctx.path,
      operationId: ctx.operationId,
      pointer,
      direction: ctx.direction,
      location: ctx.location,
      fieldPath: ctx.fieldPath,
      parameterName: ctx.parameterName,
      parameterIn: ctx.parameterIn,
      statusCode: ctx.statusCode,
      oldValue: oldSchema.types,
      newValue: null,
      summary: `Type constraint removed on ${subject} (${oldSchema.types.join(" | ")} -> any)`,
      reason:
        ctx.direction === "request"
          ? "Removing a type restriction accepts all previously valid inputs."
          : "Response schema is now unconstrained; consumers assuming the old type may break."
    });
  } else if (oldSchema.types.length === 0 && newSchema.types.length > 0) {
    emit(changes, {
      ruleId: "schema-type-added",
      severity: ctx.direction === "request" ? "potential" : "compatible",
      method: ctx.method,
      path: ctx.path,
      operationId: ctx.operationId,
      pointer,
      direction: ctx.direction,
      location: ctx.location,
      fieldPath: ctx.fieldPath,
      parameterName: ctx.parameterName,
      parameterIn: ctx.parameterIn,
      statusCode: ctx.statusCode,
      oldValue: null,
      newValue: newSchema.types,
      summary: `Type constraint added on ${subject} (any -> ${newSchema.types.join(" | ")})`,
      reason:
        ctx.direction === "request"
          ? "Previously unconstrained request values must now match the newly declared type."
          : "Response now declares an explicit type, narrowing the contract."
    });
  }

  // 2. Nullability changes (direction-sensitive, covers 3.0 nullable and 3.1 type array)
  if (oldSchema.nullable !== newSchema.nullable) {
    if (!oldSchema.nullable && newSchema.nullable) {
      emit(changes, {
        ruleId: "schema-nullability-changed",
        severity: ctx.direction === "request" ? "compatible" : "breaking",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: false,
        newValue: true,
        summary: `${subject} became nullable`,
        reason:
          ctx.direction === "request"
            ? "Accepting null in addition to existing values is backward-compatible for callers."
            : "Response may now return null where consumers expect a non-null value."
      });
    } else {
      emit(changes, {
        ruleId: "schema-nullability-changed",
        severity: ctx.direction === "request" ? "breaking" : "compatible",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: true,
        newValue: false,
        summary: `${subject} is no longer nullable`,
        reason:
          ctx.direction === "request"
            ? "Callers that currently send null for this field will be rejected."
            : "Response no longer returns null, which is compatible with existing consumers."
      });
    }
  }

  // 3. Const value changes
  if (oldSchema.constValue && newSchema.constValue) {
    if (canonicalStringify(oldSchema.constValue.value) !== canonicalStringify(newSchema.constValue.value)) {
      emit(changes, {
        ruleId: "schema-const-changed",
        severity: "breaking",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: oldSchema.constValue.value,
        newValue: newSchema.constValue.value,
        summary: `Constant value changed on ${subject}`,
        reason: "Constant value no longer matches the previous contract."
      });
    }
  }

  if (Boolean(oldSchema.constValue) !== Boolean(newSchema.constValue)) {
    const added = Boolean(newSchema.constValue);
    emit(changes, { ...ctx, pointer, ruleId: added ? "schema-const-added" : "schema-const-removed",
      severity: added ? (ctx.direction === "request" ? "breaking" : "compatible")
                      : (ctx.direction === "request" ? "compatible" : "potential"),
      oldValue: oldSchema.constValue?.value, newValue: newSchema.constValue?.value,
      summary: `Constant restriction ${added ? "added to" : "removed from"} ${subject}`,
      reason: added ? "The value must now equal the declared constant." : "The value may now differ from the previous constant."
    });
  }

  // 4. Enum changes (direction-sensitive)
  if (oldSchema.enumValues || newSchema.enumValues) {
    if (oldSchema.enumValues && newSchema.enumValues) {
      const oldMap = new Map(oldSchema.enumValues.map((v) => [canonicalStringify(v), v]));
      const newMap = new Map(newSchema.enumValues.map((v) => [canonicalStringify(v), v]));

      const removed: unknown[] = [];
      for (const [k, v] of oldMap.entries()) {
        if (!newMap.has(k)) {
          removed.push(v);
        }
      }
      const added: unknown[] = [];
      for (const [k, v] of newMap.entries()) {
        if (!oldMap.has(k)) {
          added.push(v);
        }
      }

      if (removed.length > 0) {
        emit(changes, {
          ruleId: "schema-enum-value-removed",
          severity: ctx.direction === "request" ? "breaking" : "compatible",
          method: ctx.method,
          path: ctx.path,
          operationId: ctx.operationId,
          pointer,
          direction: ctx.direction,
          location: ctx.location,
          fieldPath: ctx.fieldPath,
          parameterName: ctx.parameterName,
          parameterIn: ctx.parameterIn,
          statusCode: ctx.statusCode,
          oldValue: oldSchema.enumValues,
          newValue: newSchema.enumValues,
          summary: `Enum value(s) removed from ${subject}: ${removed.map((v) => JSON.stringify(v)).join(", ")}`,
          reason:
            ctx.direction === "request"
              ? "Callers sending the removed enum value(s) will be rejected."
              : "Removing possible response enum values narrows the domain and remains compatible."
        });
      }

      if (added.length > 0) {
        emit(changes, {
          ruleId: "schema-enum-value-added",
          severity: ctx.direction === "request" ? "compatible" : "potential",
          method: ctx.method,
          path: ctx.path,
          operationId: ctx.operationId,
          pointer,
          direction: ctx.direction,
          location: ctx.location,
          fieldPath: ctx.fieldPath,
          parameterName: ctx.parameterName,
          parameterIn: ctx.parameterIn,
          statusCode: ctx.statusCode,
          oldValue: oldSchema.enumValues,
          newValue: newSchema.enumValues,
          summary: `Enum value(s) added to ${subject}: ${added.map((v) => JSON.stringify(v)).join(", ")}`,
          reason:
            ctx.direction === "request"
              ? "Accepting additional enum values is backward-compatible for existing callers."
              : "New response enum values may break exhaustive switch statements, lookup maps, or strict runtime validators in consumers."
        });
      }
    } else if (!oldSchema.enumValues && newSchema.enumValues) {
      emit(changes, {
        ruleId: "schema-enum-added",
        severity: ctx.direction === "request" ? "breaking" : "compatible",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: null,
        newValue: newSchema.enumValues,
        summary: `Enum restriction added to ${subject}`,
        reason:
          ctx.direction === "request"
            ? "Request values previously unrestricted must now match the new enum list."
            : "Restricting response values to an explicit enum is compatible with existing consumers."
      });
    } else if (oldSchema.enumValues && !newSchema.enumValues) {
      emit(changes, {
        ruleId: "schema-enum-removed",
        severity: ctx.direction === "request" ? "compatible" : "potential",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: oldSchema.enumValues,
        newValue: null,
        summary: `Enum restriction removed from ${subject}`,
        reason:
          ctx.direction === "request"
            ? "Removing an enum restriction allows all previously accepted request values."
            : "Response is no longer bounded to the previous enum values; exhaustive consumers may break."
      });
    }
  }

  // 5. Numeric and length constraints
  compareBound(changes, ctx, pointer, "minLength", "lower", oldSchema.minLength, newSchema.minLength);
  compareBound(changes, ctx, pointer, "maxLength", "upper", oldSchema.maxLength, newSchema.maxLength);
  for (const side of ["lower", "upper"] as const) {
    const oldBound = numericBound(oldSchema, side);
    const newBound = numericBound(newSchema, side);
    const keyword = side === "lower" ? (newBound.exclusive ? "exclusiveMinimum" : "minimum")
                                     : (newBound.exclusive ? "exclusiveMaximum" : "maximum");
    compareBound(changes, ctx, pointer, keyword, side, oldBound.value, newBound.value,
      oldBound.exclusive, newBound.exclusive);
  }
  compareBound(changes, ctx, pointer, "minItems", "lower", oldSchema.minItems, newSchema.minItems);
  compareBound(changes, ctx, pointer, "maxItems", "upper", oldSchema.maxItems, newSchema.maxItems);

  if (oldSchema.pattern !== newSchema.pattern) {
    emit(changes, {
      ruleId: "schema-pattern-changed",
      severity: oldSchema.pattern !== undefined && newSchema.pattern === undefined
        ? ctx.direction === "request"
          ? "compatible"
          : "potential"
        : "potential",
      method: ctx.method,
      path: ctx.path,
      operationId: ctx.operationId,
      pointer,
      direction: ctx.direction,
      location: ctx.location,
      fieldPath: ctx.fieldPath,
      parameterName: ctx.parameterName,
      parameterIn: ctx.parameterIn,
      statusCode: ctx.statusCode,
      oldValue: oldSchema.pattern ?? null,
      newValue: newSchema.pattern ?? null,
      summary: `Pattern changed on ${subject}`,
      reason:
        oldSchema.pattern !== undefined && newSchema.pattern === undefined
          ? ctx.direction === "request"
            ? "Removing a regex constraint accepts all previously valid request values."
            : "Removing a response regex guarantee may break consumers relying on the format."
          : "Regex equivalence cannot be decided statically; verify whether existing values still satisfy the new pattern."
    });
  }

  if (oldSchema.format !== newSchema.format) {
    emit(changes, {
      ruleId: "schema-format-changed",
      severity:
        oldSchema.format !== undefined && newSchema.format === undefined
          ? ctx.direction === "request"
            ? "compatible"
            : "potential"
          : "potential",
      method: ctx.method,
      path: ctx.path,
      operationId: ctx.operationId,
      pointer,
      direction: ctx.direction,
      location: ctx.location,
      fieldPath: ctx.fieldPath,
      parameterName: ctx.parameterName,
      parameterIn: ctx.parameterIn,
      statusCode: ctx.statusCode,
      oldValue: oldSchema.format ?? null,
      newValue: newSchema.format ?? null,
      summary: `Format changed on ${subject} (${oldSchema.format ?? "none"} -> ${newSchema.format ?? "none"})`,
      reason:
        "Format semantics are validator-dependent; verify whether existing values and parsers remain compatible."
    });
  }

  if (oldSchema.multipleOf !== newSchema.multipleOf) {
    emit(changes, {
      ruleId: "schema-multiple-of-changed",
      severity:
        oldSchema.multipleOf !== undefined && newSchema.multipleOf === undefined
          ? ctx.direction === "request"
            ? "compatible"
            : "potential"
          : "potential",
      method: ctx.method,
      path: ctx.path,
      operationId: ctx.operationId,
      pointer,
      direction: ctx.direction,
      location: ctx.location,
      fieldPath: ctx.fieldPath,
      parameterName: ctx.parameterName,
      parameterIn: ctx.parameterIn,
      statusCode: ctx.statusCode,
      oldValue: oldSchema.multipleOf ?? null,
      newValue: newSchema.multipleOf ?? null,
      summary: `multipleOf changed on ${subject} (${String(oldSchema.multipleOf ?? "none")} -> ${String(newSchema.multipleOf ?? "none")})`,
      reason: "Changing multipleOf may reject previously valid values or alter numeric granularity expectations."
    });
  }

  if (Boolean(oldSchema.uniqueItems) !== Boolean(newSchema.uniqueItems)) {
    const becameUnique = !oldSchema.uniqueItems && newSchema.uniqueItems;
    emit(changes, {
      ruleId: "schema-unique-items-changed",
      severity: becameUnique
        ? ctx.direction === "request"
          ? "breaking"
          : "compatible"
        : ctx.direction === "request"
          ? "compatible"
          : "potential",
      method: ctx.method,
      path: ctx.path,
      operationId: ctx.operationId,
      pointer,
      direction: ctx.direction,
      location: ctx.location,
      fieldPath: ctx.fieldPath,
      parameterName: ctx.parameterName,
      parameterIn: ctx.parameterIn,
      statusCode: ctx.statusCode,
      oldValue: Boolean(oldSchema.uniqueItems),
      newValue: Boolean(newSchema.uniqueItems),
      summary: `uniqueItems changed on ${subject} (${String(Boolean(oldSchema.uniqueItems))} -> ${String(Boolean(newSchema.uniqueItems))})`,
      reason: becameUnique
        ? ctx.direction === "request"
          ? "Duplicate array items in requests will now be rejected."
          : "Response guarantees unique array items."
        : ctx.direction === "request"
          ? "Duplicate array items are now accepted in requests."
          : "Response arrays may now contain duplicates."
    });
  }

  if (oldSchema.additionalProperties !== newSchema.additionalProperties) {
    if (oldSchema.additionalProperties !== false && newSchema.additionalProperties === false) {
      emit(changes, {
        ruleId: "schema-additional-properties-disallowed",
        severity: ctx.direction === "request" ? "breaking" : "compatible",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: oldSchema.additionalProperties ?? true,
        newValue: false,
        summary: `Additional properties disallowed on ${subject}`,
        reason:
          ctx.direction === "request"
            ? "Requests containing undocumented extra fields will now be rejected."
            : "Disallowing extra response properties tightens the contract without breaking known consumers."
      });
    } else if (oldSchema.additionalProperties === false && newSchema.additionalProperties !== false) {
      emit(changes, {
        ruleId: "schema-additional-properties-allowed",
        severity: ctx.direction === "request" ? "compatible" : "potential",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: false,
        newValue: newSchema.additionalProperties ?? true,
        summary: `Additional properties allowed on ${subject}`,
        reason:
          ctx.direction === "request"
            ? "Accepting additional request properties is backward-compatible."
            : "Consumers using strict object validation (e.g. closed schemas) may reject undocumented response fields."
      });
    }
  }

  // 6. Object properties and requiredness
  const hidden = (schema?: NormalizedSchema) => ctx.direction === "request" ? schema?.readOnly : schema?.writeOnly;
  const oldReq = new Set(oldSchema.required.filter(k => !hidden(oldSchema.properties[k])));
  const newReq = new Set(newSchema.required.filter(k => !hidden(newSchema.properties[k])));
  const propNames = [...new Set([...Object.keys(oldSchema.properties), ...Object.keys(newSchema.properties), ...oldReq, ...newReq])].sort();

  for (const propName of propNames) {
    const oldProp = hidden(oldSchema.properties[propName]) ? undefined : oldSchema.properties[propName];
    const newProp = hidden(newSchema.properties[propName]) ? undefined : newSchema.properties[propName];
    const nextFieldPath = joinFieldPath(ctx.fieldPath, propName);

    if (!oldProp && !newProp && oldReq.has(propName) !== newReq.has(propName)) {
      const required = newReq.has(propName);
      emit(changes, { ...ctx, pointer: `${pointer}/required`, fieldPath: nextFieldPath,
        ruleId: required ? "schema-property-became-required" : "schema-property-became-optional",
        severity: required === (ctx.direction === "request") ? "breaking" : "compatible",
        oldValue: !required, newValue: required,
        summary: `Property "${nextFieldPath}" became ${required ? "required" : "optional"}`,
        reason: `The ${ctx.direction} schema ${required ? "requires" : "allows omission of"} this property.`
      });
    }
    if (oldProp && !newProp) {
      emit(changes, {
        ruleId: "schema-property-removed",
        severity: ctx.direction === "response" || newSchema.additionalProperties === false ? "breaking" : "potential",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer: oldProp.pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: nextFieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: formatSchemaTypes(oldProp.types, oldProp.nullable),
        newValue: null,
        summary: `Property "${nextFieldPath}" removed from ${ctx.location}`,
        reason:
          ctx.direction === "response"
            ? `Consumers reading "${nextFieldPath}" from the response will receive undefined.`
            : `Callers still sending "${nextFieldPath}" may be rejected by strict validators or have the field silently ignored.`
      });
      continue;
    }

    if (!oldProp && newProp) {
      const isReq = newReq.has(propName);
      if (ctx.direction === "request" && isReq) {
        emit(changes, {
          ruleId: "schema-property-added-required",
          severity: "breaking",
          method: ctx.method,
          path: ctx.path,
          operationId: ctx.operationId,
          pointer: newProp.pointer,
          direction: ctx.direction,
          location: ctx.location,
          fieldPath: nextFieldPath,
          parameterName: ctx.parameterName,
          parameterIn: ctx.parameterIn,
          statusCode: ctx.statusCode,
          oldValue: null,
          newValue: { required: true, type: formatSchemaTypes(newProp.types, newProp.nullable) },
          summary: `Required property "${nextFieldPath}" added to ${ctx.location}`,
          reason: `Existing request callers do not send "${nextFieldPath}" and will fail validation.`
        });
      } else {
        emit(changes, {
          ruleId: isReq ? "schema-property-added-required" : "schema-property-added-optional",
          severity: "compatible",
          method: ctx.method,
          path: ctx.path,
          operationId: ctx.operationId,
          pointer: newProp.pointer,
          direction: ctx.direction,
          location: ctx.location,
          fieldPath: nextFieldPath,
          parameterName: ctx.parameterName,
          parameterIn: ctx.parameterIn,
          statusCode: ctx.statusCode,
          oldValue: null,
          newValue: { required: isReq, type: formatSchemaTypes(newProp.types, newProp.nullable) },
          summary: `${isReq ? "Required" : "Optional"} property "${nextFieldPath}" added to ${ctx.location}`,
          reason:
            ctx.direction === "request"
              ? `Optional request property "${nextFieldPath}" does not break existing callers.`
              : `New response property "${nextFieldPath}" is additive for tolerant consumers.`
        });
      }
      continue;
    }

    if (oldProp && newProp) {
      const wasReq = oldReq.has(propName);
      const isReq = newReq.has(propName);

      if (!wasReq && isReq) {
        emit(changes, {
          ruleId: "schema-property-became-required",
          severity: ctx.direction === "request" ? "breaking" : "compatible",
          method: ctx.method,
          path: ctx.path,
          operationId: ctx.operationId,
          pointer: newProp.pointer,
          direction: ctx.direction,
          location: ctx.location,
          fieldPath: nextFieldPath,
          parameterName: ctx.parameterName,
          parameterIn: ctx.parameterIn,
          statusCode: ctx.statusCode,
          oldValue: false,
          newValue: true,
          summary: `Property "${nextFieldPath}" became required in ${ctx.location}`,
          reason:
            ctx.direction === "request"
              ? `Callers omitting "${nextFieldPath}" will now fail request validation.`
              : `Response now guarantees "${nextFieldPath}" is always present.`
        });
      } else if (wasReq && !isReq) {
        emit(changes, {
          ruleId: "schema-property-became-optional",
          severity: ctx.direction === "response" ? "breaking" : "compatible",
          method: ctx.method,
          path: ctx.path,
          operationId: ctx.operationId,
          pointer: newProp.pointer,
          direction: ctx.direction,
          location: ctx.location,
          fieldPath: nextFieldPath,
          parameterName: ctx.parameterName,
          parameterIn: ctx.parameterIn,
          statusCode: ctx.statusCode,
          oldValue: true,
          newValue: false,
          summary: `Property "${nextFieldPath}" became optional in ${ctx.location}`,
          reason:
            ctx.direction === "response"
              ? `Consumers assuming "${nextFieldPath}" is always present in the response may now encounter undefined.`
              : `Callers may now omit "${nextFieldPath}" without breaking existing payloads.`
        });
      }

      compareSchemas(
        changes,
        oldProp,
        newProp,
        {
          ...ctx,
          fieldPath: nextFieldPath
        },
        depth + 1
      );
    }
  }

  // 7. Array items
  if (oldSchema.items && newSchema.items) {
    compareSchemas(
      changes,
      oldSchema.items,
      newSchema.items,
      {
        ...ctx,
        fieldPath: joinFieldPath(ctx.fieldPath, "[]")
      },
      depth + 1
    );
  }

  if (Boolean(oldSchema.items) !== Boolean(newSchema.items)) {
    const added = Boolean(newSchema.items);
    const item = newSchema.items ?? oldSchema.items!;
    if (!item.opaque && (item.types.length || item.constValue || item.enumValues || item.required.length)) {
      emit(changes, { ...ctx, pointer, ruleId: added ? "schema-items-added" : "schema-items-removed",
        severity: added ? (ctx.direction === "request" ? "breaking" : "compatible")
                        : (ctx.direction === "request" ? "compatible" : "potential"),
        summary: `Array item restriction ${added ? "added to" : "removed from"} ${subject}`,
        reason: added ? "Array elements must satisfy the new schema." : "Array elements may now fall outside the old schema."
      });
    }
  }

  // 8. Default value / deprecation notices
  if (oldSchema.hasDefault && newSchema.hasDefault) {
    if (canonicalStringify(oldSchema.defaultValue) !== canonicalStringify(newSchema.defaultValue)) {
      emit(changes, {
        ruleId: "schema-default-changed",
        severity: "potential",
        method: ctx.method,
        path: ctx.path,
        operationId: ctx.operationId,
        pointer,
        direction: ctx.direction,
        location: ctx.location,
        fieldPath: ctx.fieldPath,
        parameterName: ctx.parameterName,
        parameterIn: ctx.parameterIn,
        statusCode: ctx.statusCode,
        oldValue: oldSchema.defaultValue,
        newValue: newSchema.defaultValue,
        summary: `Default value changed on ${subject}`,
        reason: "Callers omitting this field may observe different behavior under the new default."
      });
    }
  }

  if (!oldSchema.deprecated && newSchema.deprecated) {
    emit(changes, {
      ruleId: "schema-deprecated-added",
      severity: "compatible",
      method: ctx.method,
      path: ctx.path,
      operationId: ctx.operationId,
      pointer,
      direction: ctx.direction,
      location: ctx.location,
      fieldPath: ctx.fieldPath,
      parameterName: ctx.parameterName,
      parameterIn: ctx.parameterIn,
      statusCode: ctx.statusCode,
      oldValue: false,
      newValue: true,
      summary: `${subject} was marked deprecated`,
      reason: "Deprecation signals planned removal in a future version; existing traffic still works."
    });
  }
}

function compareParameters(
  changes: ChangeRecord[],
  oldOp: NormalizedOperation,
  newOp: NormalizedOperation
): void {
  const oldByName = new Map<string, NormalizedParam[]>();
  const newByName = new Map<string, NormalizedParam[]>();

  for (const p of oldOp.parameters) {
    const list = oldByName.get(p.name) ?? [];
    list.push(p);
    oldByName.set(p.name, list);
  }
  for (const p of newOp.parameters) {
    const list = newByName.get(p.name) ?? [];
    list.push(p);
    newByName.set(p.name, list);
  }

  const allOldKeys = new Map<string, NormalizedParam>(
    oldOp.parameters.map((p) => [`${p.in}:${p.name}`, p])
  );
  const allNewKeys = new Map<string, NormalizedParam>(
    newOp.parameters.map((p) => [`${p.in}:${p.name}`, p])
  );

  // Detect exact parameter location changes when a param disappears from one `in` and appears in another.
  const matchedMovedOld = new Set<string>();
  const matchedMovedNew = new Set<string>();

  for (const oldParam of oldOp.parameters) {
    const exactKey = `${oldParam.in}:${oldParam.name}`;
    if (allNewKeys.has(exactKey)) {
      continue;
    }
    const candidates = (newByName.get(oldParam.name) ?? []).filter(
      (np) => !allOldKeys.has(`${np.in}:${np.name}`)
    );
    if (candidates.length === 1) {
      const moved = candidates[0]!;
      matchedMovedOld.add(exactKey);
      matchedMovedNew.add(`${moved.in}:${moved.name}`);
      emit(changes, {
        ruleId: "parameter-location-changed",
        severity: "breaking",
        method: newOp.method,
        path: newOp.path,
        operationId: newOp.operationId ?? oldOp.operationId,
        pointer: moved.pointer,
        direction: "request",
        location: `parameter "${moved.name}"`,
        parameterName: moved.name,
        parameterIn: moved.in,
        oldValue: oldParam.in,
        newValue: moved.in,
        summary: `Parameter "${moved.name}" moved from ${oldParam.in} to ${moved.in}`,
        reason: `Callers sending "${moved.name}" in ${oldParam.in} will break because the endpoint now expects it in ${moved.in}.`
      });
      if (oldParam.schema && moved.schema) {
        compareSchemas(changes, oldParam.schema, moved.schema, {
          method: newOp.method,
          path: newOp.path,
          operationId: newOp.operationId ?? oldOp.operationId,
          direction: "request",
          location: `${moved.in} parameter "${moved.name}"`,
          parameterName: moved.name,
          parameterIn: moved.in
        });
      }
    }
  }

  for (const oldParam of oldOp.parameters) {
    const key = `${oldParam.in}:${oldParam.name}`;
    if (matchedMovedOld.has(key)) {
      continue;
    }
    const newParam = allNewKeys.get(key);
    if (!newParam) {
      emit(changes, {
        ruleId: "parameter-removed",
        severity: oldParam.required ? "breaking" : "potential",
        method: oldOp.method,
        path: oldOp.path,
        operationId: newOp.operationId ?? oldOp.operationId,
        pointer: oldParam.pointer,
        direction: "request",
        location: `${oldParam.in} parameter "${oldParam.name}"`,
        parameterName: oldParam.name,
        parameterIn: oldParam.in,
        oldValue: { in: oldParam.in, required: oldParam.required },
        newValue: null,
        summary: `${oldParam.required ? "Required" : "Optional"} ${oldParam.in} parameter "${oldParam.name}" removed`,
        reason: oldParam.required
          ? `A previously required ${oldParam.in} parameter was removed, changing the request contract.`
          : `Callers passing "${oldParam.name}" may have the parameter silently ignored or rejected.`
      });
      continue;
    }

    if (!oldParam.required && newParam.required) {
      emit(changes, {
        ruleId: "parameter-became-required",
        severity: "breaking",
        method: newOp.method,
        path: newOp.path,
        operationId: newOp.operationId ?? oldOp.operationId,
        pointer: newParam.pointer,
        direction: "request",
        location: `${newParam.in} parameter "${newParam.name}"`,
        parameterName: newParam.name,
        parameterIn: newParam.in,
        oldValue: false,
        newValue: true,
        summary: `${newParam.in} parameter "${newParam.name}" became required`,
        reason: `Callers omitting "${newParam.name}" will now fail request validation.`
      });
    } else if (oldParam.required && !newParam.required) {
      emit(changes, {
        ruleId: "parameter-became-optional",
        severity: "compatible",
        method: newOp.method,
        path: newOp.path,
        operationId: newOp.operationId ?? oldOp.operationId,
        pointer: newParam.pointer,
        direction: "request",
        location: `${newParam.in} parameter "${newParam.name}"`,
        parameterName: newParam.name,
        parameterIn: newParam.in,
        oldValue: true,
        newValue: false,
        summary: `${newParam.in} parameter "${newParam.name}" became optional`,
        reason: "Making a request parameter optional is backward-compatible."
      });
    }

    if (oldParam.style !== newParam.style) {
      emit(changes, {
        ruleId: "parameter-style-changed",
        severity: "potential",
        method: newOp.method,
        path: newOp.path,
        operationId: newOp.operationId ?? oldOp.operationId,
        pointer: newParam.pointer,
        direction: "request",
        location: `${newParam.in} parameter "${newParam.name}"`,
        parameterName: newParam.name,
        parameterIn: newParam.in,
        oldValue: oldParam.style ?? "default",
        newValue: newParam.style ?? "default",
        summary: `Serialization style changed on ${newParam.in} parameter "${newParam.name}"`,
        reason: "Changing parameter serialization style can alter how arrays/objects are encoded on the wire."
      });
    }

    if (oldParam.schema && newParam.schema) {
      compareSchemas(changes, oldParam.schema, newParam.schema, {
        method: newOp.method,
        path: newOp.path,
        operationId: newOp.operationId ?? oldOp.operationId,
        direction: "request",
        location: `${newParam.in} parameter "${newParam.name}"`,
        parameterName: newParam.name,
        parameterIn: newParam.in
      });
    }
  }

  for (const newParam of newOp.parameters) {
    const key = `${newParam.in}:${newParam.name}`;
    if (matchedMovedNew.has(key) || allOldKeys.has(key)) {
      continue;
    }
    emit(changes, {
      ruleId: newParam.required ? "parameter-added-required" : "parameter-added-optional",
      severity: newParam.required ? "breaking" : "compatible",
      method: newOp.method,
      path: newOp.path,
      operationId: newOp.operationId ?? oldOp.operationId,
      pointer: newParam.pointer,
      direction: "request",
      location: `${newParam.in} parameter "${newParam.name}"`,
      parameterName: newParam.name,
      parameterIn: newParam.in,
      oldValue: null,
      newValue: { in: newParam.in, required: newParam.required },
      summary: `${newParam.required ? "Required" : "Optional"} ${newParam.in} parameter "${newParam.name}" added`,
      reason: newParam.required
        ? `Existing callers do not supply the new required ${newParam.in} parameter "${newParam.name}".`
        : `Optional ${newParam.in} parameter "${newParam.name}" does not break existing callers.`
    });
  }
}

function compareRequestBody(
  changes: ChangeRecord[],
  oldOp: NormalizedOperation,
  newOp: NormalizedOperation,
  oldBody: NormalizedRequestBody | undefined,
  newBody: NormalizedRequestBody | undefined
): void {
  const operationId = newOp.operationId ?? oldOp.operationId;
  if (!oldBody && newBody) {
    emit(changes, {
      ruleId: newBody.required ? "request-body-added-required" : "request-body-added-optional",
      severity: newBody.required ? "breaking" : "compatible",
      method: newOp.method,
      path: newOp.path,
      operationId,
      pointer: newBody.pointer,
      direction: "request",
      location: "requestBody",
      oldValue: null,
      newValue: { required: newBody.required },
      summary: `${newBody.required ? "Required" : "Optional"} request body added`,
      reason: newBody.required
        ? "Existing callers do not send a request body and will fail validation."
        : "Optional request body does not break existing callers."
    });
    return;
  }

  if (oldBody && !newBody) {
    emit(changes, {
      ruleId: "request-body-removed",
      severity: oldBody.required ? "breaking" : "potential",
      method: oldOp.method,
      path: oldOp.path,
      operationId,
      pointer: oldBody.pointer,
      direction: "request",
      location: "requestBody",
      oldValue: { required: oldBody.required },
      newValue: null,
      summary: "Request body removed",
      reason: oldBody.required
        ? "Callers sending the previously required request body may fail or have payloads ignored."
        : "Callers sending the optional request body may be rejected or silently ignored."
    });
    return;
  }

  if (!oldBody || !newBody) {
    return;
  }

  if (!oldBody.required && newBody.required) {
    emit(changes, {
      ruleId: "request-body-became-required",
      severity: "breaking",
      method: newOp.method,
      path: newOp.path,
      operationId,
      pointer: newBody.pointer,
      direction: "request",
      location: "requestBody",
      oldValue: false,
      newValue: true,
      summary: "Request body became required",
      reason: "Callers invoking this endpoint without a body will now fail validation."
    });
  } else if (oldBody.required && !newBody.required) {
    emit(changes, {
      ruleId: "request-body-became-optional",
      severity: "compatible",
      method: newOp.method,
      path: newOp.path,
      operationId,
      pointer: newBody.pointer,
      direction: "request",
      location: "requestBody",
      oldValue: true,
      newValue: false,
      summary: "Request body became optional",
      reason: "Making a request body optional is backward-compatible."
    });
  }

  const mediaTypes = [...new Set([...Object.keys(oldBody.content), ...Object.keys(newBody.content)])].sort();
  for (const mediaType of mediaTypes) {
    const oldMedia = oldBody.content[mediaType];
    const newMedia = newBody.content[mediaType];

    if (oldMedia && !newMedia) {
      emit(changes, {
        ruleId: "request-media-type-removed",
        severity: "breaking",
        method: newOp.method,
        path: newOp.path,
        operationId,
        pointer: oldMedia.pointer,
        direction: "request",
        location: `requestBody[${mediaType}]`,
        oldValue: mediaType,
        newValue: null,
        summary: `Request media type "${mediaType}" removed`,
        reason: `Clients sending Content-Type "${mediaType}" will receive 415 Unsupported Media Type.`
      });
    } else if (!oldMedia && newMedia) {
      emit(changes, {
        ruleId: "request-media-type-added",
        severity: "compatible",
        method: newOp.method,
        path: newOp.path,
        operationId,
        pointer: newMedia.pointer,
        direction: "request",
        location: `requestBody[${mediaType}]`,
        oldValue: null,
        newValue: mediaType,
        summary: `Request media type "${mediaType}" added`,
        reason: `Accepting an additional media type ("${mediaType}") is backward-compatible.`
      });
    } else if (oldMedia?.schema && newMedia?.schema) {
      compareSchemas(changes, oldMedia.schema, newMedia.schema, {
        method: newOp.method,
        path: newOp.path,
        operationId,
        direction: "request",
        location: `requestBody[${mediaType}]`
      });
    }
  }
}

function compareResponse(
  changes: ChangeRecord[],
  oldOp: NormalizedOperation,
  newOp: NormalizedOperation,
  oldResp: NormalizedResponse,
  newResp: NormalizedResponse
): void {
  const operationId = newOp.operationId ?? oldOp.operationId;
  const mediaTypes = [...new Set([...Object.keys(oldResp.content), ...Object.keys(newResp.content)])].sort();

  for (const mediaType of mediaTypes) {
    const oldMedia = oldResp.content[mediaType];
    const newMedia = newResp.content[mediaType];

    if (oldMedia && !newMedia) {
      emit(changes, {
        ruleId: "response-media-type-removed",
        severity: "breaking",
        method: newOp.method,
        path: newOp.path,
        operationId,
        pointer: oldMedia.pointer,
        direction: "response",
        location: `response[${newResp.statusCode}][${mediaType}]`,
        statusCode: newResp.statusCode,
        oldValue: mediaType,
        newValue: null,
        summary: `Response ${newResp.statusCode} media type "${mediaType}" removed`,
        reason: `Consumers expecting "${mediaType}" for status ${newResp.statusCode} will fail to parse the response.`
      });
    } else if (!oldMedia && newMedia) {
      emit(changes, {
        ruleId: "response-media-type-added",
        severity: "potential",
        method: newOp.method,
        path: newOp.path,
        operationId,
        pointer: newMedia.pointer,
        direction: "response",
        location: `response[${newResp.statusCode}][${mediaType}]`,
        statusCode: newResp.statusCode,
        oldValue: null,
        newValue: mediaType,
        summary: `Response ${newResp.statusCode} media type "${mediaType}" added`,
        reason: `Added response representation "${mediaType}"; verify whether existing Accept headers and parsers remain unaffected.`
      });
    } else if (oldMedia?.schema && newMedia?.schema) {
      compareSchemas(changes, oldMedia.schema, newMedia.schema, {
        method: newOp.method,
        path: newOp.path,
        operationId,
        direction: "response",
        location: `response[${newResp.statusCode}][${mediaType}]`,
        statusCode: newResp.statusCode
      });
    }
  }

  // Response headers
  const headerKeys = [...new Set([...Object.keys(oldResp.headers), ...Object.keys(newResp.headers)])].sort();
  for (const hk of headerKeys) {
    const oldH = oldResp.headers[hk];
    const newH = newResp.headers[hk];
    if (oldH && !newH) {
      emit(changes, {
        ruleId: "response-header-removed",
        severity: oldH.required ? "breaking" : "potential",
        method: newOp.method,
        path: newOp.path,
        operationId,
        pointer: oldH.pointer,
        direction: "response",
        location: `response[${newResp.statusCode}].headers.${oldH.name}`,
        statusCode: newResp.statusCode,
        oldValue: oldH.name,
        newValue: null,
        summary: `Response ${newResp.statusCode} header "${oldH.name}" removed`,
        reason: `Consumers reading header "${oldH.name}" from ${newResp.statusCode} responses may break.`
      });
    }
    if (oldH && newH && oldH.required !== newH.required) {
      emit(changes, { method: newOp.method, path: newOp.path, operationId, pointer: newH.pointer,
        ruleId: newH.required ? "response-header-became-required" : "response-header-became-optional",
        direction: "response", severity: newH.required ? "compatible" : "breaking", statusCode: newResp.statusCode,
        oldValue: oldH.required, newValue: newH.required,
        summary: `Response header "${newH.name}" became ${newH.required ? "required" : "optional"}`,
        reason: newH.required ? "The server now guarantees this header." : "The server may omit a previously guaranteed header."
      });
    }
    if (oldH && newH && oldH.schema && newH.schema) {
      compareSchemas(changes, oldH.schema, newH.schema, {
        method: newOp.method,
        path: newOp.path,
        operationId,
        direction: "response",
        location: `response[${newResp.statusCode}].headers.${newH.name}`,
        statusCode: newResp.statusCode
      });
    }
  }
}

export function compareSpecs(oldSpec: NormalizedSpec, newSpec: NormalizedSpec): ChangeRecord[] {
  const changes: ChangeRecord[] = [];
  const allKeys = [...new Set([...Object.keys(oldSpec.operations), ...Object.keys(newSpec.operations)])].sort();

  const addedOps = allKeys
    .filter((k) => !oldSpec.operations[k] && newSpec.operations[k])
    .map((k) => newSpec.operations[k]!);

  for (const key of allKeys) {
    const oldOp = oldSpec.operations[key];
    const newOp = newSpec.operations[key];

    if (oldOp && !newOp) {
      // Check if an operation was likely renamed (same method + normalized path or same operationId)
      const hintParts: string[] = [];
      const sameNormalized = addedOps.find(
        (cand) => cand.method === oldOp.method && cand.normalizedPath === oldOp.normalizedPath
      );
      if (sameNormalized) {
        hintParts.push(`Similar path "${sameNormalized.method} ${sameNormalized.path}" exists in proposed spec.`);
      } else if (oldOp.operationId) {
        const sameId = addedOps.find((cand) => cand.operationId === oldOp.operationId);
        if (sameId) {
          hintParts.push(`operationId "${oldOp.operationId}" moved to "${sameId.method} ${sameId.path}".`);
        }
      } else {
        const samePathDiffMethod = addedOps.find((cand) => cand.path === oldOp.path);
        if (samePathDiffMethod) {
          hintParts.push(`Method changed? "${samePathDiffMethod.method} ${samePathDiffMethod.path}" was added.`);
        }
      }

      emit(changes, {
        ruleId: "operation-removed",
        severity: "breaking",
        method: oldOp.method,
        path: oldOp.path,
        operationId: oldOp.operationId,
        pointer: oldOp.pointer,
        direction: "operation",
        oldValue: `${oldOp.method} ${oldOp.path}`,
        newValue: null,
        summary: `Operation ${oldOp.method} ${oldOp.path} removed`,
        reason: [
          `Consumers calling ${oldOp.method} ${oldOp.path} will receive 404/405 responses.`,
          ...hintParts
        ].join(" ")
      });
      continue;
    }

    if (!oldOp && newOp) {
      emit(changes, {
        ruleId: "operation-added",
        severity: "compatible",
        method: newOp.method,
        path: newOp.path,
        operationId: newOp.operationId,
        pointer: newOp.pointer,
        direction: "operation",
        oldValue: null,
        newValue: `${newOp.method} ${newOp.path}`,
        summary: `Operation ${newOp.method} ${newOp.path} added`,
        reason: "Adding a new operation is backward-compatible with existing consumers."
      });
      continue;
    }

    if (!oldOp || !newOp) {
      continue;
    }

    if (!oldOp.deprecated && newOp.deprecated) {
      emit(changes, {
        ruleId: "operation-deprecated",
        severity: "compatible",
        method: newOp.method,
        path: newOp.path,
        operationId: newOp.operationId,
        pointer: newOp.pointer,
        direction: "operation",
        oldValue: false,
        newValue: true,
        summary: `Operation ${newOp.method} ${newOp.path} marked deprecated`,
        reason: "Operation remains available, though consumers should plan to migrate."
      });
    }

    compareParameters(changes, oldOp, newOp);
    compareRequestBody(changes, oldOp, newOp, oldOp.requestBody, newOp.requestBody);

    const statusCodes = [...new Set([...Object.keys(oldOp.responses), ...Object.keys(newOp.responses)])].sort();
    for (const status of statusCodes) {
      const oldResp = oldOp.responses[status];
      const newResp = newOp.responses[status];
      if (oldResp && !newResp) {
        emit(changes, {
          ruleId: "response-status-removed",
          severity: "breaking",
          method: newOp.method,
          path: newOp.path,
          operationId: newOp.operationId ?? oldOp.operationId,
          pointer: oldResp.pointer,
          direction: "response",
          location: `response[${status}]`,
          statusCode: status,
          oldValue: status,
          newValue: null,
          summary: `Response status ${status} removed`,
          reason: `Consumers handling HTTP ${status} may break if that status is no longer returned.`
        });
      } else if (!oldResp && newResp) {
        emit(changes, {
          ruleId: "response-status-added",
          severity: status.startsWith("2") || status.startsWith("4") || status.startsWith("5") ? "potential" : "compatible",
          method: newOp.method,
          path: newOp.path,
          operationId: newOp.operationId ?? oldOp.operationId,
          pointer: newResp.pointer,
          direction: "response",
          location: `response[${status}]`,
          statusCode: status,
          oldValue: null,
          newValue: status,
          summary: `Response status ${status} added`,
          reason: status.startsWith("2")
            ? `New success status ${status} may surprise consumers expecting only the previous 2xx status code(s).`
            : `New error status ${status} may not be explicitly handled by existing consumers.`
        });
      } else if (oldResp && newResp) {
        compareResponse(changes, oldOp, newOp, oldResp, newResp);
      }
    }
  }

  // Deterministic sort: severity -> path -> method -> direction -> pointer -> ruleId -> id
  changes.sort((a, b) => {
    const bySev = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySev !== 0) return bySev;
    const byPath = a.path.localeCompare(b.path);
    if (byPath !== 0) return byPath;
    const byMethod = a.method.localeCompare(b.method);
    if (byMethod !== 0) return byMethod;
    const byDir = a.direction.localeCompare(b.direction);
    if (byDir !== 0) return byDir;
    const byPtr = a.pointer.localeCompare(b.pointer);
    if (byPtr !== 0) return byPtr;
    const byRule = a.ruleId.localeCompare(b.ruleId);
    if (byRule !== 0) return byRule;
    return a.id.localeCompare(b.id);
  });

  // Opaque references can hide entire path items, responses or headers on either side.
  const unresolved = new Set([...oldSpec.unsupported, ...newSpec.unsupported]
    .filter(u => u.kind === "external-ref" || u.kind === "cyclic-ref").map(u => u.pointer));
  return changes.filter(change => {
    let pointer = change.pointer;
    while (pointer) {
      if (unresolved.has(pointer)) return false;
      pointer = pointer.slice(0, Math.max(0, pointer.lastIndexOf("/")));
    }
    return true;
  });
}
