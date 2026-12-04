import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";

export type ManifestVersion = {
  version: number;
  file: string;
};

export type ManifestDocument = {
  id: string;
  type: string;
  title: string;
  versions: ManifestVersion[];
};

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeVersions(raw: unknown): ManifestVersion[] {
  if (!Array.isArray(raw)) return [];
  const versions: ManifestVersion[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry === "string") {
      versions.push({ version: index + 1, file: entry });
      return;
    }
    if (!isRecord(entry)) return;
    const file = typeof entry.file === "string" ? entry.file : typeof entry.filename === "string" ? entry.filename : null;
    if (!file) return;
    const version = typeof entry.version === "number" ? entry.version : index + 1;
    versions.push({ version, file });
  });
  return versions.sort((a, b) => a.version - b.version);
}

export function loadManifest(): ManifestDocument[] {
  const file = path.join(env.fixturesDir, "documents.json");
  if (!fs.existsSync(file)) {
    throw new Error(`Document manifest not found at ${file}`);
  }
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  const entries = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.documents) ? raw.documents : [];

  const documents: ManifestDocument[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id : null;
    const type = typeof entry.type === "string" ? entry.type : null;
    if (!id || !type) continue;
    const versions = normalizeVersions(entry.versions);
    if (versions.length === 0) continue;
    documents.push({
      id,
      type,
      title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : id,
      versions,
    });
  }
  return documents;
}

export function fixtureFilePath(filename: string): string {
  return path.join(env.fixturesDir, "documents", filename);
}
