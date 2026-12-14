/**
 * Minimal, dependency-free JSON Schema validator for tool call arguments.
 * Validates object shape, required keys, primitive/container types, and enum values
 * before permission prompts, hooks, or tool execution run.
 */

interface JsonSchemaProperty {
  type?: string;
  enum?: unknown[];
  nullable?: boolean;
  items?: JsonSchemaProperty;
}

interface JsonSchemaObject {
  type?: string;
  required?: string[];
  properties?: Record<string, JsonSchemaProperty>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    default:
      return true;
  }
}

function coerceScalar(value: unknown, type: string): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if ((type === "integer" || type === "number") && /^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (type === "boolean" && (text === "true" || text === "false")) return text === "true";
  return value;
}

/**
 * Accept harmless variations that models commonly send: `null` for an optional field means
 * "not set", and numbers or booleans may arrive as strings. Anything else is left for
 * `validateToolArgs` to reject. Returns a new object; the input is not changed.
 */
export function normalizeToolArgs(schema: Record<string, unknown>, args: unknown): unknown {
  if (!isPlainObject(args)) return args;
  const objSchema = schema as JsonSchemaObject;
  const required = new Set(Array.isArray(objSchema.required) ? objSchema.required : []);
  const properties = isPlainObject(objSchema.properties) ? objSchema.properties : {};

  const out: Record<string, unknown> = { ...args };
  for (const [key, spec] of Object.entries(properties)) {
    // Union types (type arrays, anyOf) may accept null or strings themselves.
    if (!(key in out) || typeof spec.type !== "string") continue;
    if (out[key] === null) {
      const nullAllowed = spec.type === "null" || spec.nullable === true || spec.enum?.includes(null);
      if (!required.has(key) && !nullAllowed) delete out[key];
      continue;
    }
    out[key] = coerceScalar(out[key], spec.type);
  }
  return out;
}

export function validateToolArgs(schema: Record<string, unknown>, args: unknown): string | null {
  if (!isPlainObject(args)) {
    return "expected a JSON object";
  }

  const objSchema = schema as JsonSchemaObject;
  const required = Array.isArray(objSchema.required) ? objSchema.required : [];
  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      return `missing required field '${key}'`;
    }
  }

  const properties = isPlainObject(objSchema.properties) ? objSchema.properties : {};
  for (const [key, spec] of Object.entries(properties)) {
    if (!(key in args) || args[key] === undefined) continue;
    const value = args[key];
    if (spec.type && !matchesType(value, spec.type)) {
      return `field '${key}' should be ${spec.type}`;
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
      return `field '${key}' must be one of: ${spec.enum.map(String).join(", ")}`;
    }
    if (spec.type === "array" && Array.isArray(value) && spec.items?.type) {
      for (let i = 0; i < value.length; i++) {
        if (!matchesType(value[i], spec.items.type)) {
          return `field '${key}[${i}]' should be ${spec.items.type}`;
        }
      }
    }
  }

  return null;
}
