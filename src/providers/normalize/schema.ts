import type { SchemaDialect } from "../types.ts";

type Json = Record<string, unknown>;

const GEMINI_DROP = new Set(["$schema", "additionalProperties", "default", "examples", "title", "$id", "$comment"]);
const MINIMAL_KEEP = new Set(["type", "description", "properties", "required", "items", "enum"]);

function collapseUnion(node: Json): Json {
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const variants = node[key];
    if (!Array.isArray(variants)) continue;
    const real = variants.filter((v) => !(v && typeof v === "object" && (v as Json).type === "null"));
    const pick = (real[0] ?? variants[0]) as Json | undefined;
    const { [key]: _drop, ...rest } = node;
    return { ...rest, ...(pick ?? {}) };
  }
  return node;
}

function walk(value: unknown, dialect: SchemaDialect): unknown {
  if (Array.isArray(value)) return value.map((v) => walk(v, dialect));
  if (!value || typeof value !== "object") return value;
  let node = value as Json;
  if (dialect === "minimal") node = collapseUnion(node);
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) {
    if (dialect === "gemini" && GEMINI_DROP.has(k)) continue;
    if (dialect === "gemini" && k === "format" && typeof v === "string" && !["enum", "date-time"].includes(v)) continue;
    if (dialect === "minimal" && !MINIMAL_KEEP.has(k)) continue;
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v as Json).map(([pk, pv]) => [pk, walk(pv, dialect)]));
    } else {
      out[k] = walk(v, dialect);
    }
  }
  if (dialect !== "openai" && out.type === "object" && out.properties === undefined) out.properties = {};
  return out;
}

export function sanitizeSchema(schema: Record<string, unknown>, dialect: SchemaDialect): Record<string, unknown> {
  if (dialect === "openai") return schema;
  return walk(schema, dialect) as Record<string, unknown>;
}
