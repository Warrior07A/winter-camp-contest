import { withTransaction } from "../db/index.js";
import { HttpError } from "../http-error.js";

export type ReviewInput = {
  action: "approve" | "correct";
  value?: string | null;
  note?: string | null;
  reviewer?: string | null;
};

const MAX_TEXT = 2000;

function clean(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

export async function reviewValue(valueId: string, input: ReviewInput) {
  const note = clean(input.note);
  const reviewer = clean(input.reviewer, 120) ?? "reviewer";

  return withTransaction(async (client) => {
    const found = await client.query<{
      id: string;
      extracted_value: string | null;
      version_status: string;
      version_number: number;
      document_id: string;
    }>(
      `select v.id, v.extracted_value, v.document_id, dv.status as version_status, dv.version_number
         from provenance.values v
         join provenance.document_versions dv on dv.id = v.version_id
        where v.id = $1
        for update of v`,
      [valueId]
    );
    const value = found.rows[0];
    if (!value) throw new HttpError(404, "Value not found.");

    let action: "approved" | "corrected";
    let correctedValue: string | null = null;

    if (input.action === "approve") {
      action = "approved";
    } else {
      correctedValue = clean(input.value);
      if (!correctedValue) throw new HttpError(400, "A correction needs a non-empty value.");
      action = "corrected";
    }

    await client.query(
      `insert into provenance.reviews (value_id, action, original_value, corrected_value, note, reviewer, carried_over)
       values ($1, $2, $3, $4, $5, $6, false)
       on conflict (value_id) do update set
         action = excluded.action,
         original_value = excluded.original_value,
         corrected_value = excluded.corrected_value,
         note = excluded.note,
         reviewer = excluded.reviewer,
         carried_over = false,
         updated_at = now()`,
      [valueId, action, value.extracted_value, correctedValue, note, reviewer]
    );

    // A deliberate review is no longer merely carried over, even though the
    // provenance pointer (carried_from_value_id) is kept.
    const updated = await client.query<{ review_status: string }>(
      `update provenance.values
          set review_status = $2, carried_over = false, updated_at = now()
        where id = $1
        returning review_status`,
      [valueId, action === "approved" ? "approved" : "corrected"]
    );

    return {
      valueId,
      reviewStatus: updated.rows[0]?.review_status ?? (action === "approved" ? "approved" : "corrected"),
      action,
      correctedValue,
      note,
      reviewer,
      versionNumber: value.version_number,
      versionStatus: value.version_status,
    };
  });
}

export async function resetReview(valueId: string) {
  return withTransaction(async (client) => {
    const found = await client.query<{ id: string }>(`select id from provenance.values where id = $1 for update`, [valueId]);
    if (!found.rows[0]) throw new HttpError(404, "Value not found.");

    await client.query(`delete from provenance.reviews where value_id = $1`, [valueId]);
    await client.query(
      `update provenance.values set review_status = 'pending', carried_over = false, updated_at = now() where id = $1`,
      [valueId]
    );
    return { valueId, reviewStatus: "pending" as const };
  });
}
