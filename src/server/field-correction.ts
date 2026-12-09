import { isDeepStrictEqual } from "node:util";
import type { FieldCorrection, FieldIssue } from "./planning-contracts";

type Schema = Record<string, unknown>;
type Field = { key: string; path: FieldIssue["path"]; reason: string; repairFields?: string[] };
type Target = Field & { schema: Schema; fields?: Field[] };
const reserved = new Set(["__proto__", "constructor", "prototype"]);

function get(value: unknown, key: string | number): unknown {
  return value && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string | number, unknown>)[key] : undefined;
}

function alternatives(node: Schema): Schema[] | undefined {
  const variants = node.anyOf ?? node.oneOf;
  return Array.isArray(variants) ? (variants as Schema[]).flatMap((variant) => alternatives(variant) ?? [variant]) : undefined;
}

function schemaAt(schema: unknown, data: unknown, path: FieldIssue["path"]): Schema | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const node = schema as Schema;
  if (!path.length) return node;
  const variants = alternatives(node);
  if (variants) {
    const discriminators = new Set(variants.flatMap((variant) =>
      Object.keys(variant.properties ?? {}).filter((key) => get(get(variant.properties, key), "const") !== undefined)));
    const matching = variants.filter((variant) => [...discriminators].every((key) => {
      const value = get(data, key);
      if (value === undefined) return true;
      const property = get(variant.properties, key);
      if (!property) return false;
      const literal = get(property, "const");
      const values = get(property, "enum");
      return literal !== undefined ? isDeepStrictEqual(value, literal) : !Array.isArray(values) || values.includes(value);
    }));
    const resolved = matching.map((variant) => schemaAt(variant, data, path));
    const first = resolved[0];
    return first && resolved.every((item) => isDeepStrictEqual(first, item)) ? first : undefined;
  }
  const [key, ...remaining] = path;
  if (typeof key === "string" && reserved.has(key)) return undefined;
  const child = typeof key === "number" ? get(node.prefixItems, key) ?? node.items : get(node.properties, key);
  return schemaAt(child, get(data, key), remaining);
}

function projectFields(node: Schema, fields: string[]): Schema | undefined {
  const variants = alternatives(node);
  if (variants) {
    const projections = variants.map((variant) => projectFields(variant, fields));
    if (projections.some((projected) => projected === undefined)) return undefined;
    const usable = projections.filter((projected) => Object.keys(projected?.properties ?? {}).length);
    // A projected value can match more than one original branch after other fields are removed.
    return usable.length ? { anyOf: usable } : undefined;
  }
  if (node.type !== "object" || !node.properties || typeof node.properties !== "object") return undefined;
  return {
    type: "object",
    properties: Object.fromEntries(fields.filter((key) => get(node.properties, key) !== undefined).map((key) => [key, get(node.properties, key)])),
    required: Array.isArray(node.required) ? node.required.filter((key) => fields.includes(key)) : [],
    additionalProperties: false,
  };
}

function matchesProjection(node: Schema, value: object): boolean {
  const variants = alternatives(node);
  if (variants) return variants.some((variant) => matchesProjection(variant, value));
  if (Array.isArray(node.required) && node.required.some((key) => !Object.hasOwn(value, key))) return false;
  return Object.entries(value).every(([key, item]) => {
    const property = get(node.properties, key);
    if (!property) return false;
    const literal = get(property, "const");
    const values = get(property, "enum");
    return literal !== undefined ? isDeepStrictEqual(literal, item) : !Array.isArray(values) || values.includes(item);
  });
}

function targetSchema(schema: Schema, value: unknown, target: Pick<Field, "path" | "repairFields">): Schema | undefined {
  const node = schemaAt(schema, value, target.path);
  if (!node || !target.repairFields) return node;
  if (!target.repairFields.length || target.repairFields.some((key) => reserved.has(key))) return undefined;
  return projectFields(node, target.repairFields);
}

export function createFieldCorrection(value: unknown, issues: FieldIssue[], schema: Schema, visibleBudget = 2048): FieldCorrection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || issues.length === 0) return undefined;
  const sorted = [...issues].sort((a, b) => a.path.length - b.path.length);
  const eligible: FieldIssue[] = [];
  for (const issue of sorted) {
    if (eligible.some((entry) => {
      if (!entry.path.every((part, i) => part === issue.path[i])) return false;
      if (!entry.repairFields) return true;
      if (entry.path.length === issue.path.length) return issue.repairFields?.every((key) => entry.repairFields!.includes(key));
      const next = issue.path[entry.path.length];
      return typeof next === "string" && entry.repairFields.includes(next);
    })) continue;
    if (!issue.path.length || !targetSchema(schema, value, issue)) return undefined;
    eligible.push(issue);
  }
  const estimatedTokens = 32 + eligible.reduce((total, issue) => {
    const { path, repairFields } = issue;
    const prior = path.reduce(get, value as unknown);
    const selected = repairFields ? Object.fromEntries(repairFields.map((key) => [key, get(prior, key)])) : prior;
    const target = targetSchema(schema, value, issue);
    const overhead = target?.type === "object" || target?.type === "array" || (target && alternatives(target)) ? 192 : 28;
    return total + overhead + Math.ceil((JSON.stringify(selected)?.length ?? 0) / 2);
  }, 0);
  if (estimatedTokens > visibleBudget) return undefined;
  return { partial: value as Record<string, unknown>, issues: eligible, estimatedTokens };
}

export function correctionPacket(correction: FieldCorrection, schema: Schema) {
  const grouped = new Map<string, FieldIssue[]>();
  for (const issue of correction.issues) {
    const path = issue.path.length > 2 && typeof issue.path[1] === "number" ? issue.path.slice(0, 2) : issue.path;
    const key = JSON.stringify(path);
    grouped.set(key, [...(grouped.get(key) ?? []), issue]);
  }
  const targets = [...grouped.values()].map((issues, i): Target => {
    const key = `replacement${i + 1}`;
    const fields: Field[] = issues.map(({ path, message, repairFields }, j) => ({
      key: `field${j + 1}`, path, reason: message, ...(repairFields ? { repairFields } : {}),
    }));
    if (fields.length > 1) {
      return { key, path: fields[0].path.slice(0, 2), reason: "Replace the listed fields in this row.", fields,
        schema: exactObject(fields.map((field) => [field.key, replacementSchema(field)])) };
    }
    return { ...fields[0], key, schema: replacementSchema(fields[0]) };
  });

  function replacementSchema(field: Field) {
    const projected = targetSchema(schema, correction.partial, field);
    if (!field.path.length || !projected) throw new Error("A repair must target an existing contract field.");
    return projected;
  }
  return { targets, schema: exactObject(targets.map(({ key, schema }) => [key, schema])) };
}

function exactObject(fields: [string, Schema][]) {
  return { type: "object", properties: Object.fromEntries(fields), required: fields.map(([key]) => key), additionalProperties: false };
}

function requireExactKeys(value: unknown, fields: Field[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      fields.some(({ key }) => !Object.hasOwn(value, key))) throw new Error("The response did not provide exactly the requested replacements.");
}

export function applyFieldCorrection(previous: FieldCorrection, targets: Target[], response: unknown) {
  requireExactKeys(response, targets);
  const copy = structuredClone(previous.partial);
  for (const target of targets) {
    const value = get(response, target.key);
    if (target.fields) {
      requireExactKeys(value, target.fields);
      for (const field of target.fields) replace(field, get(value, field.key), get(target.schema.properties, field.key) as Schema);
    } else replace(target, value, target.schema);
  }
  function replace({ path, repairFields }: Field, value: unknown, schema: Schema) {
    const parent = path.slice(0, -1).reduce<unknown>((value, part) => get(value, part), copy);
    if (!parent || typeof parent !== "object") throw new Error("A repair cannot manufacture a missing parent object.");
    const key = path.at(-1)!;
    const record = parent as Record<string | number, unknown>;
    if (!repairFields) {
      record[key] = value;
      return;
    }
    const prior = record[key];
    if (!prior || typeof prior !== "object" || Array.isArray(prior) || !value || typeof value !== "object" || Array.isArray(value) ||
        !matchesProjection(schema, value)) {
      throw new Error("A related-field replacement must satisfy one of the permitted field groups.");
    }
    const keep = Object.entries(prior).filter(([field]) => !repairFields.includes(field));
    record[key] = Object.fromEntries([...keep, ...Object.entries(value)]);
  }
  return copy;
}
