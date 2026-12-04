import type { DbClient } from "../db/index.js";
import type { PreparedValue } from "./prepare.js";
import { locateEvidence, normalizeForCompare } from "./evidence.js";

type ValueWithReview = {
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
  review_id: string | null;
  review_action: string | null;
  review_corrected_value: string | null;
  review_note: string | null;
  review_reviewer: string | null;
};

async function loadValues(client: DbClient, versionId: string): Promise<ValueWithReview[]> {
  const result = await client.query<ValueWithReview>(
    `select v.*,
            r.id as review_id,
            r.action as review_action,
            r.corrected_value as review_corrected_value,
            r.note as review_note,
            r.reviewer as review_reviewer
       from provenance.values v
       left join provenance.reviews r on r.value_id = v.id
      where v.version_id = $1`,
    [versionId]
  );
  return result.rows;
}

/**
 * Decides whether a previously stored value still has the same support in the new
 * version's text. "Unchanged" means:
 *   - the normalized extracted value is identical, and
 *   - the previous version's evidence passage still appears literally in the new
 *     version's text (or, for gaps, the gap reason code is the same).
 *
 * This is deliberately not an offset comparison: adding a line item shifts every
 * character offset in the document, but leaves the supporting text intact. It is
 * also tolerant of the model choosing a different, equally valid quote for the same
 * unchanged value — the old quote still proves the value did not change.
 */
function stillSupported(previous: ValueWithReview, prepared: PreparedValue, newText: string): boolean {
  if (prepared.isGap || previous.is_gap) {
    return prepared.isGap && previous.is_gap && prepared.gapCode === previous.gap_code;
  }
  if (!prepared.extractedValue || !previous.extracted_value) return false;
  if (normalizeForCompare(prepared.extractedValue) !== normalizeForCompare(previous.extracted_value)) return false;
  if (!previous.evidence_quote) return false;
  return locateEvidence(newText, previous.evidence_quote) !== null;
}

export type PersistResult = {
  insertedOrUpdated: number;
  carried: number;
  pending: number;
  gaps: number;
};

/**
 * Writes one version's extracted fields.
 *
 * Idempotency: there is a unique (version_id, field_key) constraint and every write
 * is an upsert, so retrying an extraction can never duplicate a value.
 *
 * Carry-over: if the previous version's value still has the same support (see
 * stillSupported), the previous review is copied forward and marked carried_over.
 * If it does not, the value returns to pending with a pointer to the previous value,
 * so the reviewer can see exactly what changed.
 */
export async function persistVersionValues(
  client: DbClient,
  params: {
    documentId: string;
    versionId: string;
    previousVersionId: string | null;
    newText: string;
    values: PreparedValue[];
  }
): Promise<PersistResult> {
  const { documentId, versionId, previousVersionId, values, newText } = params;

  const existing = await loadValues(client, versionId);
  const existingByKey = new Map(existing.map((value) => [value.field_key, value]));

  const previous = previousVersionId ? await loadValues(client, previousVersionId) : [];
  const previousByKey = new Map(previous.map((value) => [value.field_key, value]));

  let carried = 0;
  let pending = 0;
  let gaps = 0;

  for (const prepared of values) {
    const current = existingByKey.get(prepared.fieldKey) ?? null;
    const prev = previousByKey.get(prepared.fieldKey) ?? null;

    const stillMatchesExisting = current ? stillSupported(current, prepared, newText) : false;
    const stillMatchesPrevious = prev ? stillSupported(prev, prepared, newText) : false;

    let reviewStatus = "pending";
    let carriedOver = false;
    let evidenceChanged = false;
    let carriedFromValueId: string | null = null;
    let previousValueId: string | null = prev?.id ?? null;
    let mode: "keep" | "copy" | "reset" = "reset";
    let reviewToCopy: ValueWithReview | null = null;

    if (current && stillMatchesExisting) {
      // Re-extracting the same version produced equivalent output: preserve the
      // reviewer's work exactly as it was.
      reviewStatus = current.review_status;
      carriedOver = current.carried_over;
      evidenceChanged = current.evidence_changed;
      carriedFromValueId = current.carried_from_value_id;
      previousValueId = current.previous_value_id;
      mode = "keep";
    } else if (prev && stillMatchesPrevious && prev.review_status !== "pending" && prev.review_id) {
      reviewStatus = prev.review_status;
      carriedOver = true;
      evidenceChanged = false;
      carriedFromValueId = prev.id;
      previousValueId = prev.id;
      reviewToCopy = prev;
      mode = "copy";
    } else {
      evidenceChanged = Boolean(prev) && !stillMatchesPrevious;
    }

    if (reviewStatus === "pending") carriedOver = false;
    if (carriedOver) carried += 1;
    else pending += 1;
    if (prepared.isGap) gaps += 1;

    const upsert = await client.query<{ id: string }>(
      `insert into provenance.values (
         document_id, version_id, field_key, field_label, display_order,
         extracted_value, is_gap, gap_code, gap_reason,
         evidence_quote, evidence_start, evidence_end, evidence_hash,
         review_status, carried_over, evidence_changed, carried_from_value_id, previous_value_id
       ) values (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, $15, $16, $17, $18
       )
       on conflict (version_id, field_key) do update set
         field_label = excluded.field_label,
         display_order = excluded.display_order,
         extracted_value = excluded.extracted_value,
         is_gap = excluded.is_gap,
         gap_code = excluded.gap_code,
         gap_reason = excluded.gap_reason,
         evidence_quote = excluded.evidence_quote,
         evidence_start = excluded.evidence_start,
         evidence_end = excluded.evidence_end,
         evidence_hash = excluded.evidence_hash,
         review_status = excluded.review_status,
         carried_over = excluded.carried_over,
         evidence_changed = excluded.evidence_changed,
         carried_from_value_id = excluded.carried_from_value_id,
         previous_value_id = excluded.previous_value_id,
         updated_at = now()
       returning id`,
      [
        documentId,
        versionId,
        prepared.fieldKey,
        prepared.fieldLabel,
        prepared.displayOrder,
        prepared.extractedValue,
        prepared.isGap,
        prepared.gapCode,
        prepared.gapReason,
        prepared.evidenceQuote,
        prepared.evidenceStart,
        prepared.evidenceEnd,
        prepared.evidenceHash,
        reviewStatus,
        carriedOver,
        evidenceChanged,
        carriedFromValueId,
        previousValueId,
      ]
    );

    const valueId = upsert.rows[0]!.id;

    if (mode === "copy" && reviewToCopy) {
      await client.query(
        `insert into provenance.reviews (
           value_id, action, original_value, corrected_value, note, reviewer,
           carried_over, carried_from_review_id
         ) values ($1, $2, $3, $4, $5, $6, true, $7)
         on conflict (value_id) do update set
           action = excluded.action,
           original_value = excluded.original_value,
           corrected_value = excluded.corrected_value,
           note = excluded.note,
           reviewer = excluded.reviewer,
           carried_over = true,
           carried_from_review_id = excluded.carried_from_review_id,
           updated_at = now()`,
        [
          valueId,
          reviewToCopy.review_action ?? (reviewToCopy.review_status === "corrected" ? "corrected" : "approved"),
          prepared.extractedValue,
          reviewToCopy.review_corrected_value,
          reviewToCopy.review_note,
          reviewToCopy.review_reviewer ?? "reviewer",
          reviewToCopy.review_id,
        ]
      );
    } else if (mode === "reset") {
      await client.query("delete from provenance.reviews where value_id = $1", [valueId]);
    }
  }

  const keys = values.map((value) => value.fieldKey);
  await client.query(`delete from provenance.values where version_id = $1 and not (field_key = any($2::text[]))`, [
    versionId,
    keys,
  ]);

  return { insertedOrUpdated: values.length, carried, pending, gaps };
}
