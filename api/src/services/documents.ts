import crypto from "node:crypto";
import type { Request } from "express";
import { query, withTransaction } from "../db/index.js";
import { HttpError } from "../http-error.js";
import { getTypeConfig, requireTypeConfig, type TypeConfig } from "../fields.js";
import { ensureExtraction } from "../runs.js";
import { assertPdf, InvalidPdfError, removeStoredFile, sha256, storePdf } from "../storage.js";

type VersionCounts = {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carried_over: number;
  gaps: number;
  gaps_pending: number;
};

const EMPTY_COUNTS: VersionCounts = {
  total: 0,
  pending: 0,
  approved: 0,
  corrected: 0,
  carried_over: 0,
  gaps: 0,
  gaps_pending: 0,
};

type DocumentRow = {
  id: string;
  source_key: string | null;
  type: string;
  title: string;
  current_version_id: string | null;
  status: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

type VersionRow = {
  id: string;
  document_id: string;
  version_number: number;
  filename: string;
  storage_path: string;
  sha256: string;
  file_size: number;
  parsed_text: string | null;
  status: string;
  error: string | null;
  heartbeat_at: string | null;
  extraction_started_at: string | null;
  extraction_finished_at: string | null;
  llm_model: string | null;
  created_at: string;
  updated_at: string;
};

type ValueRow = {
  id: string;
  document_id: string;
  version_id: string;
  field_key: string;
  field_label: string;
  display_order: number;
  extracted_value: string | null;
  is_gap: boolean;
  gap_code: string | null;
  gap_reason: string | null;
  evidence_quote: string | null;
  evidence_start: number | null;
  evidence_end: number | null;
  evidence_hash: string | null;
  review_status: string;
  carried_over: boolean;
  evidence_changed: boolean;
  carried_from_value_id: string | null;
  previous_value_id: string | null;
  review_action: string | null;
  review_corrected_value: string | null;
  review_note: string | null;
  review_reviewer: string | null;
  review_created_at: string | null;
  review_carried_over: boolean | null;
};

type CountsInput = Partial<Record<keyof VersionCounts, number | string | null>>;

function mapCounts(row: CountsInput | undefined): VersionCounts {
  if (!row) return { ...EMPTY_COUNTS };
  return {
    total: Number(row.total ?? 0),
    pending: Number(row.pending ?? 0),
    approved: Number(row.approved ?? 0),
    corrected: Number(row.corrected ?? 0),
    carried_over: Number(row.carried_over ?? 0),
    gaps: Number(row.gaps ?? 0),
    gaps_pending: Number(row.gaps_pending ?? 0),
  };
}

function progressFromCounts(counts: VersionCounts) {
  const reviewed = counts.approved + counts.corrected + counts.carried_over;
  return {
    pending: counts.pending,
    approved: counts.approved,
    corrected: counts.corrected,
    carriedOver: counts.carried_over,
    gaps: counts.gaps,
    gapsPending: counts.gaps_pending,
    total: counts.total,
    reviewed,
  };
}

function getTypeLabel(type: string): string {
  return getTypeConfig(type)?.label ?? type;
}

function versionCountsQuery(where: string): string {
  return `
    select version_id,
           count(*)::int as total,
           count(*) filter (where review_status = 'pending')::int as pending,
           count(*) filter (where review_status = 'approved' and not carried_over)::int as approved,
           count(*) filter (where review_status = 'corrected' and not carried_over)::int as corrected,
           count(*) filter (where carried_over)::int as carried_over,
           count(*) filter (where is_gap)::int as gaps,
           count(*) filter (where is_gap and review_status = 'pending')::int as gaps_pending
      from provenance.values
     ${where}
     group by version_id`;
}

async function loadVersions(documentId: string): Promise<Array<VersionRow & { counts: VersionCounts }>> {
  const versions = await query<VersionRow>(
    `select * from provenance.document_versions where document_id = $1 order by version_number desc`,
    [documentId]
  );
  const counts = await query<VersionCounts & { version_id: string }>(versionCountsQuery("where version_id = any($1::uuid[])"), [
    versions.rows.map((version) => version.id),
  ]);
  const countByVersion = new Map(counts.rows.map((row) => [row.version_id, mapCounts(row)]));
  return versions.rows.map((version) => ({ ...version, counts: countByVersion.get(version.id) ?? { ...EMPTY_COUNTS } }));
}

async function loadValues(versionId: string): Promise<ValueRow[]> {
  const result = await query<ValueRow>(
    `select v.*,
            r.action as review_action,
            r.corrected_value as review_corrected_value,
            r.note as review_note,
            r.reviewer as review_reviewer,
            r.created_at::text as review_created_at,
            r.carried_over as review_carried_over
       from provenance.values v
       left join provenance.reviews r on r.value_id = v.id
      where v.version_id = $1
      order by v.display_order asc`,
    [versionId]
  );
  return result.rows;
}

type PreviousRow = ValueRow & { version_number: number };

async function loadPreviousValues(valueIds: string[]): Promise<Map<string, PreviousRow>> {
  if (valueIds.length === 0) return new Map();
  const result = await query<PreviousRow>(
    `select v.*,
            dv.version_number,
            r.action as review_action,
            r.corrected_value as review_corrected_value,
            r.note as review_note,
            r.reviewer as review_reviewer,
            r.created_at::text as review_created_at,
            r.carried_over as review_carried_over
       from provenance.values v
       join provenance.document_versions dv on dv.id = v.version_id
       left join provenance.reviews r on r.value_id = v.id
      where v.id = any($1::uuid[])`,
    [valueIds]
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

function reviewOf(row: ValueRow | PreviousRow | null) {
  if (!row || !row.review_action) return null;
  return {
    action: row.review_action,
    originalValue: row.extracted_value,
    correctedValue: row.review_corrected_value,
    note: row.review_note,
    reviewer: row.review_reviewer ?? "reviewer",
    createdAt: row.review_created_at,
    carriedOver: Boolean(row.review_carried_over),
  };
}

function valueDto(row: ValueRow, previous: PreviousRow | null) {
  const review = reviewOf(row);
  const effectiveValue =
    row.review_action === "corrected" ? row.review_corrected_value : row.extracted_value;

  return {
    id: row.id,
    fieldKey: row.field_key,
    fieldLabel: row.field_label,
    extractedValue: row.extracted_value,
    effectiveValue,
    isGap: row.is_gap,
    gapCode: row.gap_code,
    gapReason: row.gap_reason,
    evidence: row.evidence_quote
      ? { quote: row.evidence_quote, start: row.evidence_start, end: row.evidence_end }
      : null,
    reviewStatus: row.review_status,
    carriedOver: row.carried_over,
    carriedFromValueId: row.carried_from_value_id,
    evidenceChanged: row.evidence_changed,
    review,
    previous: previous
      ? {
          id: previous.id,
          versionNumber: previous.version_number,
          extractedValue: previous.extracted_value,
          effectiveValue:
            previous.review_action === "corrected"
              ? previous.review_corrected_value
              : previous.extracted_value,
          reviewStatus: previous.review_status,
          isGap: previous.is_gap,
          gapReason: previous.gap_reason,
          evidenceQuote: previous.evidence_quote,
          review: reviewOf(previous),
        }
      : null,
  };
}

export async function listDocuments() {
  const result = await query<
    DocumentRow & {
      version_number: number | null;
      version_status: string | null;
      version_error: string | null;
      version_created_at: string | null;
      total: number | null;
      pending: number | null;
      approved: number | null;
      corrected: number | null;
      carried_over: number | null;
      gaps: number | null;
      gaps_pending: number | null;
    }
  >(
    `select d.*,
            v.version_number,
            v.status as version_status,
            v.error as version_error,
            v.created_at as version_created_at,
            c.total, c.pending, c.approved, c.corrected, c.carried_over, c.gaps, c.gaps_pending
       from provenance.documents d
       left join provenance.document_versions v on v.id = d.current_version_id
       left join lateral (
         select count(*)::int as total,
                count(*) filter (where review_status = 'pending')::int as pending,
                count(*) filter (where review_status = 'approved' and not carried_over)::int as approved,
                count(*) filter (where review_status = 'corrected' and not carried_over)::int as corrected,
                count(*) filter (where carried_over)::int as carried_over,
                count(*) filter (where is_gap)::int as gaps,
                count(*) filter (where is_gap and review_status = 'pending')::int as gaps_pending
           from provenance.values
          where version_id = d.current_version_id
       ) c on true
      order by (coalesce(c.pending, 0) > 0) desc, d.updated_at desc`
  );

  return result.rows.map((row) => ({
    id: row.id,
    type: row.type,
    typeLabel: getTypeLabel(row.type),
    title: row.title,
    status: row.version_status ?? row.status,
    lastError: row.version_error ?? row.last_error,
    currentVersion: row.version_number
      ? {
          id: row.current_version_id,
          number: row.version_number,
          status: row.version_status,
          error: row.version_error,
          createdAt: row.version_created_at,
        }
      : null,
    progress: progressFromCounts(mapCounts(row)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export async function getDocumentDetail(documentId: string, versionId?: string) {
  const doc = await query<DocumentRow>(`select * from provenance.documents where id = $1`, [documentId]);
  const document = doc.rows[0];
  if (!document) throw new HttpError(404, "Document not found.");

  const versions = await loadVersions(documentId);
  if (versions.length === 0) throw new HttpError(409, "Document has no versions.");

  const selected = versionId
    ? versions.find((version) => version.id === versionId)
    : versions.find((version) => version.id === document.current_version_id) ?? versions[0]!;
  if (!selected) throw new HttpError(404, "Version not found for this document.");

  const values = await loadValues(selected.id);
  const previousIds = [...new Set(values.map((value) => value.previous_value_id).filter((id): id is string => Boolean(id)))];
  const previousById = await loadPreviousValues(previousIds);

  const config: TypeConfig | null = getTypeConfig(document.type);
  const counts = mapCounts(selected.counts);

  return {
    document: {
      id: document.id,
      type: document.type,
      typeLabel: getTypeLabel(document.type),
      title: document.title,
      status: selected.status,
      lastError: selected.error,
      currentVersionId: document.current_version_id,
      createdAt: document.created_at,
      updatedAt: selected.updated_at,
    },
    versions: versions.map((version) => ({
      id: version.id,
      number: version.version_number,
      status: version.status,
      error: version.error,
      filename: version.filename,
      createdAt: version.created_at,
      extractionStartedAt: version.extraction_started_at,
      extractionFinishedAt: version.extraction_finished_at,
      progress: progressFromCounts(version.counts),
    })),
    activeVersion: {
      id: selected.id,
      number: selected.version_number,
      status: selected.status,
      error: selected.error,
      filename: selected.filename,
      createdAt: selected.created_at,
      extractionStartedAt: selected.extraction_started_at,
      extractionFinishedAt: selected.extraction_finished_at,
      llmModel: selected.llm_model,
      isCurrent: selected.id === document.current_version_id,
    },
    expectedFields: (config?.fields ?? []).map((field) => ({
      key: field.key,
      label: field.label,
      description: field.description,
    })),
    values: values.map((value) => valueDto(value, value.previous_value_id ? previousById.get(value.previous_value_id) ?? null : null)),
    progress: progressFromCounts(counts),
    sourceText: selected.parsed_text,
  };
}

export async function getProgress(documentId: string, versionId?: string) {
  const doc = await query<DocumentRow>(`select * from provenance.documents where id = $1`, [documentId]);
  const document = doc.rows[0];
  if (!document) throw new HttpError(404, "Document not found.");

  const targetId = versionId ?? document.current_version_id;
  if (!targetId) throw new HttpError(409, "Document has no current version.");

  const version = await query<VersionRow>(
    `select * from provenance.document_versions where id = $1 and document_id = $2`,
    [targetId, documentId]
  );
  const row = version.rows[0];
  if (!row) throw new HttpError(404, "Version not found for this document.");

  const counts = await query<VersionCounts>(versionCountsQuery("where version_id = $1"), [row.id]);
  return {
    documentId,
    versionId: row.id,
    versionNumber: row.version_number,
    status: row.status,
    ...progressFromCounts(mapCounts(counts.rows[0])),
    updatedAt: row.updated_at,
  };
}

type RunHistoryRow = {
  id: string;
  version_id: string;
  version_number: number;
  attempt: number;
  status: string;
  error: string | null;
  llm_model: string | null;
  prompt: string | null;
  raw_response: unknown;
  job_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
};

/**
 * Extraction audit trail: every attempt, its prompt, raw model response and outcome.
 * Prompt/response are stored on the run (and mirrored on the version) so a reviewer
 * or operator can reproduce exactly what the model saw and said.
 */
export async function getRunHistory(documentId: string, versionId?: string) {
  const doc = await query<DocumentRow>(`select * from provenance.documents where id = $1`, [documentId]);
  if (!doc.rows[0]) throw new HttpError(404, "Document not found.");

  const params: unknown[] = [documentId];
  let filter = "";
  if (versionId) {
    params.push(versionId);
    filter = "and r.version_id = $2";
  }

  const result = await query<RunHistoryRow>(
    `select r.id, r.version_id, v.version_number, r.attempt, r.status, r.error,
            r.llm_model, r.prompt, r.raw_response, r.job_id,
            r.started_at, r.finished_at, r.created_at
       from provenance.extraction_runs r
       join provenance.document_versions v on v.id = r.version_id
      where v.document_id = $1 ${filter}
      order by v.version_number desc, r.attempt desc`,
    params
  );

  return {
    documentId,
    runs: result.rows.map((row) => ({
      id: row.id,
      versionId: row.version_id,
      versionNumber: row.version_number,
      attempt: row.attempt,
      status: row.status,
      error: row.error,
      model: row.llm_model,
      prompt: row.prompt,
      rawResponse: row.raw_response,
      jobId: row.job_id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      createdAt: row.created_at,
    })),
  };
}

function decodeFilename(name: string): string {
  try {
    return Buffer.from(name, "latin1").toString("utf8");
  } catch {
    return name;
  }
}function defaultTitle(config: TypeConfig, filename: string): string {
  const clean = filename.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim();
  return clean ? `${config.label} — ${clean}` : config.label;
}

function readUpload(req: Request): { buffer: Buffer; filename: string; mimetype: string } {
  const file = req.file;
  if (!file) throw new HttpError(400, "Attach a PDF using the multipart field named \"file\".");
  return { buffer: file.buffer, filename: decodeFilename(file.originalname), mimetype: file.mimetype };
}

export async function createDocument(req: Request) {
  const { buffer, filename } = readUpload(req);
  try {
    assertPdf(buffer);
  } catch (error) {
    if (error instanceof InvalidPdfError) throw new HttpError(400, error.message);
    throw error;
  }

  const type = typeof req.body?.type === "string" ? req.body.type.trim() : "";
  if (!type) throw new HttpError(400, "The multipart field \"type\" is required.");
  let config: TypeConfig;
  try {
    config = requireTypeConfig(type);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }

  const requestedTitle = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  const title = (requestedTitle || defaultTitle(config, filename)).slice(0, 200);
  const documentId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const sha = sha256(buffer);
  const storagePath = await storePdf(buffer, documentId, 1, sha);

  try {
    await withTransaction(async (client) => {
      await client.query(
        `insert into provenance.documents (id, type, title, status) values ($1, $2, $3, 'queued')`,
        [documentId, type, title]
      );
      await client.query(
        `insert into provenance.document_versions
           (id, document_id, version_number, filename, storage_path, sha256, file_size, status)
         values ($1, $2, 1, $3, $4, $5, $6, 'queued')`,
        [versionId, documentId, filename, storagePath, sha, buffer.length]
      );
      await client.query(`update provenance.documents set current_version_id = $2 where id = $1`, [documentId, versionId]);
    });
  } catch (error) {
    await removeStoredFile(storagePath);
    throw error;
  }

  await ensureExtraction(versionId);
  return { documentId, versionId, versionNumber: 1, status: "queued" as const };
}

export async function addVersion(req: Request) {
  const documentId = req.params.id!;
  const { buffer, filename } = readUpload(req);
  try {
    assertPdf(buffer);
  } catch (error) {
    if (error instanceof InvalidPdfError) throw new HttpError(400, error.message);
    throw error;
  }

  const doc = await query<DocumentRow>(`select * from provenance.documents where id = $1`, [documentId]);
  if (!doc.rows[0]) throw new HttpError(404, "Document not found.");
  requireTypeConfig(doc.rows[0].type);

  const sha = sha256(buffer);
  const versionId = crypto.randomUUID();
  let storagePath = "";
  let versionNumber = 1;

  try {
    await withTransaction(async (client) => {
      const locked = await client.query<DocumentRow>(`select * from provenance.documents where id = $1 for update`, [documentId]);
      if (!locked.rows[0]) throw new HttpError(404, "Document not found.");

      const next = await client.query<{ next: number }>(
        `select coalesce(max(version_number), 0) + 1 as next from provenance.document_versions where document_id = $1`,
        [documentId]
      );
      versionNumber = next.rows[0]?.next ?? 1;
      storagePath = await storePdf(buffer, documentId, versionNumber, sha);

      await client.query(
        `insert into provenance.document_versions
           (id, document_id, version_number, filename, storage_path, sha256, file_size, status)
         values ($1, $2, $3, $4, $5, $6, $7, 'queued')`,
        [versionId, documentId, versionNumber, filename, storagePath, sha, buffer.length]
      );
      await client.query(
        `update provenance.documents
            set current_version_id = $2, status = 'queued', last_error = null, updated_at = now()
          where id = $1`,
        [documentId, versionId]
      );
    });
  } catch (error) {
    if (storagePath) await removeStoredFile(storagePath);
    throw error;
  }

  await ensureExtraction(versionId);
  return { documentId, versionId, versionNumber, status: "queued" as const };
}

export async function retryExtraction(documentId: string, versionId?: string) {
  const doc = await query<DocumentRow>(`select * from provenance.documents where id = $1`, [documentId]);
  const document = doc.rows[0];
  if (!document) throw new HttpError(404, "Document not found.");

  const targetId = versionId ?? document.current_version_id;
  if (!targetId) throw new HttpError(409, "Document has no current version.");

  const version = await query<VersionRow>(
    `select * from provenance.document_versions where id = $1 and document_id = $2`,
    [targetId, documentId]
  );
  const row = version.rows[0];
  if (!row) throw new HttpError(404, "Version not found for this document.");
  if (row.status === "extracted") throw new HttpError(409, "This version has already been extracted.");
  if (row.status === "extracting") {
    await ensureExtraction(row.id);
    return { documentId, versionId: row.id, status: row.status };
  }

  await withTransaction(async (client) => {
    await client.query(
      `update provenance.document_versions
          set status = 'queued', error = null, heartbeat_at = null, updated_at = now()
        where id = $1`,
      [row.id]
    );
    if (document.current_version_id === row.id) {
      await client.query(
        `update provenance.documents set status = 'queued', last_error = null, updated_at = now() where id = $1`,
        [documentId]
      );
    }
  });

  await ensureExtraction(row.id);
  return { documentId, versionId: row.id, status: "queued" as const };
}

export { mapCounts, progressFromCounts };
