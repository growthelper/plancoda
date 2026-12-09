type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  anyOf?: Schema[];
  const?: string;
  enum?: string[];
  minItems?: number;
  maxItems?: number;
};

const planningEnums = new Set(["kind", "deadlineKind", "verdict", "severity", "metric"]);

// Keep the JSON fields, but collapse branches and leave value constraints to local validation.
export function geminiSchema(source: Record<string, unknown>) {
  const root = source as Schema;
  function alternatives(field: Schema): Schema[] {
    return field.anyOf ? field.anyOf.flatMap(alternatives) : [field];
  }
  function project(fields: Schema[]): Record<string, unknown> {
    const variants = fields.flatMap(alternatives);
    const types = [...new Set(variants.map(({ type }) => type).filter((type): type is string => Boolean(type)))];
    const result: Record<string, unknown> = {};
    if (types.length) result.type = types.length === 1 ? types[0] : types;
    const objects = variants.filter(({ type }) => type === "object");
    if (objects.length) {
      const names = new Set(objects.flatMap(({ properties }) => Object.keys(properties ?? {})));
      result.properties = Object.fromEntries([...names].map((name) => [
        name, project(objects.flatMap(({ properties }) => properties?.[name] ? [properties[name]] : [])),
      ]));
      const required = [...names].filter((name) => objects.every((object) => object.required?.includes(name)));
      if (required.length) result.required = required;
      result.additionalProperties = false;
    }
    const items = variants.flatMap((field) => field.items ? [field.items] : []);
    if (items.length) result.items = project(items);
    return result;
  }

  function describe(field: Schema, name?: string): string {
    if (field.const !== undefined) return JSON.stringify(field.const);
    if (field.enum?.length && planningEnums.has(name ?? "")) return field.enum.map((value) => JSON.stringify(value)).join("|");
    if (field.anyOf) return [...new Set(field.anyOf.map((choice) => describe(choice, name)))].join(" | ");
    if (field.type === "object") {
      const keys = Object.entries(field.properties ?? {}).map(([key, child]) =>
        `${key}${field.required?.includes(key) ? "" : "?"}: ${describe(child, key)}`);
      return `{${keys.join(", ")}}`;
    }
    if (field.type === "array" && field.items) {
      if (field.maxItems === 0) return "[]";
      const size = field.minItems === undefined && field.maxItems === undefined ? "" :
        ` (${field.minItems ?? 0}–${field.maxItems ?? "any"} items)`;
      return `array of (${describe(field.items)})${size}`;
    }
    return field.type ?? "JSON value";
  }
  return {
    schema: project([root]),
    guide: `Use this field guide for the JSON: ? means optional, | separates alternatives, and type names describe values. ${describe(root)}`,
  };
}
