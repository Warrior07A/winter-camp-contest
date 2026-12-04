import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";

export type FieldDef = {
  key: string;
  label: string;
  description: string;
  order: number;
};

export type TypeConfig = {
  type: string;
  label: string;
  fields: FieldDef[];
  fieldByKey: Map<string, FieldDef>;
};

type UnknownRecord = Record<string, unknown>;

function titleize(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeFields(raw: unknown): FieldDef[] {
  const fields: FieldDef[] = [];
  const seen = new Set<string>();
  const push = (key: string, label?: unknown, description?: unknown) => {
    const cleanKey = key.trim();
    if (!cleanKey || seen.has(cleanKey)) return;
    seen.add(cleanKey);
    fields.push({
      key: cleanKey,
      label: typeof label === "string" && label.trim() ? label.trim() : titleize(cleanKey),
      description: typeof description === "string" ? description.trim() : "",
      order: fields.length,
    });
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === "string") push(entry);
      else if (isRecord(entry) && typeof entry.key === "string") {
        push(entry.key, entry.label, entry.description);
      }
    }
  } else if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string") push(key, value);
      else if (isRecord(value)) push(key, value.label, value.description);
      else push(key);
    }
  }

  return fields;
}

function normalizeType(type: string, raw: unknown): TypeConfig {
  let label = titleize(type);
  let rawFields: unknown = raw;
  if (isRecord(raw)) {
    if (typeof raw.label === "string" && raw.label.trim()) label = raw.label.trim();
    if (Array.isArray(raw.fields)) rawFields = raw.fields;
    else if (isRecord(raw.fields)) rawFields = raw.fields;
    else {
      // Allow { invoice_number: "..." } directly under the type key.
      const { label: _label, ...rest } = raw;
      rawFields = rest;
    }
  }
  const fields = normalizeFields(rawFields);
  if (fields.length === 0) throw new Error(`No fields configured for document type "${type}"`);
  return {
    type,
    label,
    fields,
    fieldByKey: new Map(fields.map((field) => [field.key, field])),
  };
}

let cache: Map<string, TypeConfig> | null = null;

export function loadFieldConfig(force = false): Map<string, TypeConfig> {
  if (cache && !force) return cache;
  const file = path.join(env.fixturesDir, "expected-fields.json");
  if (!fs.existsSync(file)) {
    throw new Error(`Expected fields file not found at ${file}`);
  }
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!isRecord(raw)) throw new Error("expected-fields.json must be a JSON object");

  const container = isRecord(raw.documents) ? raw.documents : isRecord(raw.types) ? raw.types : raw;
  const types = new Map<string, TypeConfig>();
  for (const [type, value] of Object.entries(container)) {
    types.set(type, normalizeType(type, value));
  }
  if (types.size === 0) throw new Error("expected-fields.json contains no document types");
  cache = types;
  return cache;
}

export function getTypeConfig(type: string): TypeConfig | null {
  return loadFieldConfig().get(type) ?? null;
}

export function requireTypeConfig(type: string): TypeConfig {
  const config = getTypeConfig(type);
  if (!config) {
    const known = [...loadFieldConfig().keys()].join(", ");
    throw new Error(`Unknown document type "${type}". Known types: ${known}`);
  }
  return config;
}

export function listTypeConfigs(): TypeConfig[] {
  return [...loadFieldConfig().values()];
}
