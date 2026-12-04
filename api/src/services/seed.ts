import fs from "node:fs/promises";
import { query, withTransaction } from "../db/index.js";
import { logger } from "../logger.js";
import { fixtureFilePath, loadManifest } from "../manifest.js";
import { requireTypeConfig } from "../fields.js";
import { ensureExtraction } from "../runs.js";
import { sha256, storePdf } from "../storage.js";

const log = logger("seed");

export type SeedResult = {
  documents: number;
  versions: number;
  skipped: number;
};

/**
 * Seeds version 1 of every manifest document. Version 2+ are intentionally left
 * for the user to upload, so the re-extraction flow can be exercised.
 * Safe to run repeatedly: documents are keyed by source_key and versions by
 * (document_id, version_number).
 */
export async function seedFixtures(): Promise<SeedResult> {
  const manifest = loadManifest();
  const result: SeedResult = { documents: 0, versions: 0, skipped: 0 };

  for (const entry of manifest) {
    try {
      requireTypeConfig(entry.type);
    } catch (error) {
      log.warn(`skipping ${entry.id}: ${(error as Error).message}`);
      result.skipped += 1;
      continue;
    }

    const seedVersion = entry.versions[0];
    if (!seedVersion) {
      result.skipped += 1;
      continue;
    }

    const existingDoc = await query<{ id: string; current_version_id: string | null }>(
      `select id, current_version_id from provenance.documents where source_key = $1`,
      [entry.id]
    );

    let documentId = existingDoc.rows[0]?.id;
    let createdDoc = false;

    if (!documentId) {
      const inserted = await query<{ id: string }>(
        `insert into provenance.documents (source_key, type, title, status)
         values ($1, $2, $3, 'queued')
         on conflict (source_key) do nothing
         returning id`,
        [entry.id, entry.type, entry.title]
      );
      documentId = inserted.rows[0]?.id;
      createdDoc = Boolean(documentId);
      if (!documentId) {
        const again = await query<{ id: string }>(`select id from provenance.documents where source_key = $1`, [entry.id]);
        documentId = again.rows[0]?.id;
      }
      if (!documentId) {
        log.warn(`could not create document ${entry.id}`);
        result.skipped += 1;
        continue;
      }
    }

    if (createdDoc) result.documents += 1;

    const existingVersion = await query<{ id: string }>(
      `select id from provenance.document_versions where document_id = $1 and version_number = $2`,
      [documentId, seedVersion.version]
    );
    if (existingVersion.rows[0]) continue;

    const filePath = fixtureFilePath(seedVersion.file);
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch {
      log.warn(`fixture ${seedVersion.file} not found at ${filePath}; skipping ${entry.id}`);
      result.skipped += 1;
      continue;
    }

    const sha = sha256(buffer);
    const storagePath = await storePdf(buffer, documentId, seedVersion.version, sha);

    try {
      await withTransaction(async (client) => {
        await client.query(
          `insert into provenance.document_versions
             (document_id, version_number, filename, storage_path, sha256, file_size, status)
           values ($1, $2, $3, $4, $5, $6, 'queued')
           on conflict (document_id, version_number) do nothing`,
          [documentId, seedVersion.version, seedVersion.file, storagePath, sha, buffer.length]
        );

        await client.query(
          `update provenance.documents
              set current_version_id = coalesce(current_version_id, (
                    select id from provenance.document_versions
                     where document_id = $1 and version_number = $2
                  )),
                  updated_at = now()
            where id = $1`,
          [documentId, seedVersion.version]
        );
      });
    } catch (error) {
      log.warn(`failed to insert seeded version for ${entry.id}: ${(error as Error).message}`);
      result.skipped += 1;
      continue;
    }

    const version = await query<{ id: string }>(
      `select id from provenance.document_versions where document_id = $1 and version_number = $2`,
      [documentId, seedVersion.version]
    );
    if (version.rows[0]) {
      await ensureExtraction(version.rows[0].id);
      result.versions += 1;
      log.info(`seeded ${entry.id} v${seedVersion.version} (${entry.title})`);
    }
  }

  return result;
}
