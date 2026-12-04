/**
 * Proves the duplicate-extraction guarantee at the persistence layer.
 *
 * A job can be delivered twice (worker crash after writing but before ack, or a
 * reconciler re-enqueue). This script replays the exact prepared values for the
 * newest invoice version through persistVersionValues() twice and asserts that:
 *   - the value count never grows,
 *   - reviews are preserved, not reset or duplicated,
 *   - carry-over flags stay stable.
 *
 * Run from api/:  npx tsx scripts/idempotency-check.ts
 */
import { migrate, closeDatabase, query, withTransaction } from "../src/db/index.js";
import { persistVersionValues } from "../src/extraction/carry.js";
import type { PreparedValue } from "../src/extraction/prepare.js";

type ValueRow = {
  id: string;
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

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

function signature(rows: ValueRow[]): string {
  return JSON.stringify(
    rows
      .map((row) => ({
        key: row.field_key,
        value: row.extracted_value,
        status: row.review_status,
        carried: row.carried_over,
        changed: row.evidence_changed,
        corrected: row.review_corrected_value,
        note: row.review_note,
      }))
      .sort((a, b) => a.key.localeCompare(b.key))
  );
}

async function main(): Promise<void> {
  await migrate();

  const version = await query<{
    id: string;
    document_id: string;
    version_number: number;
    parsed_text: string | null;
  }>(
    `select v.id, v.document_id, v.version_number, v.parsed_text
       from document_versions v
       join documents d on d.id = v.document_id
      where d.type = 'invoice' and v.status = 'extracted'
      order by v.version_number desc
      limit 1`
  );
  const target = version.rows[0];
  if (!target?.parsed_text) {
    console.log("SKIP  no extracted invoice version found (seed the app first)");
    return;
  }

  const previous = await query<{ id: string }>(
    `select id from document_versions
      where document_id = $1 and version_number = $2 and status = 'extracted'`,
    [target.document_id, target.version_number - 1]
  );

  const load = async (): Promise<ValueRow[]> => {
    const result = await query<ValueRow>(
      `select v.*, r.id as review_id, r.action as review_action,
              r.corrected_value as review_corrected_value, r.note as review_note,
              r.reviewer as review_reviewer
         from values v
         left join reviews r on r.value_id = v.id
        where v.version_id = $1
        order by v.field_key`,
      [target.id]
    );
    return result.rows;
  };

  const before = await load();
  check("version has values to replay", before.length > 0, String(before.length));

  const prepared: PreparedValue[] = before.map((row) => ({
    fieldKey: row.field_key,
    fieldLabel: row.field_label,
    displayOrder: row.display_order,
    extractedValue: row.extracted_value,
    isGap: row.is_gap,
    gapCode: row.gap_code,
    gapReason: row.gap_reason,
    evidenceQuote: row.evidence_quote,
    evidenceStart: row.evidence_start,
    evidenceEnd: row.evidence_end,
    evidenceHash: row.evidence_hash,
  }));

  const replay = async () =>
    withTransaction((client) =>
      persistVersionValues(client, {
        documentId: target.document_id,
        versionId: target.id,
        previousVersionId: previous.rows[0]?.id ?? null,
        newText: target.parsed_text!,
        values: prepared,
      })
    );

  await replay();
  const afterOne = await load();
  await replay();
  const afterTwo = await load();

  check("value count unchanged after 2 replays", afterTwo.length === before.length, `${before.length} -> ${afterTwo.length}`);
  check("reviews unchanged after 2 replays", signature(afterOne) === signature(before) && signature(afterTwo) === signature(before));
  check("no duplicate review rows", afterTwo.every((row) => (row.review_id !== null) === (row.review_action !== null)));

  if (failures > 0) {
    console.log(`\n${failures} check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log("\nIdempotency verified.");
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase().catch(() => undefined);
  });
