import { withTransaction, one } from "./db/index.js";
import { enqueueRun } from "./queue.js";
import { logger } from "./logger.js";

const log = logger("runs");

export type ActiveRun = {
  id: string;
  version_id: string;
  attempt: number;
  status: "queued" | "running";
};

/**
 * Creates at most one queued/running run per version. The partial unique index in
 * Postgres is the backstop; the advisory lock keeps normal callers from colliding.
 */
export async function ensureActiveRun(versionId: string): Promise<ActiveRun | null> {
  return withTransaction(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [versionId]);

    const active = await client.query<ActiveRun>(
      `select id, version_id, attempt, status
         from provenance.extraction_runs
        where version_id = $1 and status in ('queued', 'running')
        order by attempt desc
        limit 1`,
      [versionId]
    );
    if (active.rows[0]) return active.rows[0];

    const next = await client.query<{ attempt: number }>(
      `select coalesce(max(attempt), 0) + 1 as attempt from provenance.extraction_runs where version_id = $1`,
      [versionId]
    );
    const attempt = next.rows[0]?.attempt ?? 1;
    const inserted = await client.query<ActiveRun>(
      `insert into provenance.extraction_runs (version_id, attempt, status)
       values ($1, $2, 'queued')
       on conflict (version_id, attempt) do nothing
       returning id, version_id, attempt, status`,
      [versionId, attempt]
    );
    return inserted.rows[0] ?? null;
  });
}

/** Idempotently makes sure a queued/running run exists and has a Redis job. */
export async function ensureExtraction(versionId: string): Promise<void> {
  const run = await ensureActiveRun(versionId);
  if (!run) {
    log.warn(`could not create a run for version ${versionId}`);
    return;
  }
  await enqueueRun(run.id);
}

export async function activeRunForVersion(versionId: string): Promise<(ActiveRun & { started_at: string | null }) | null> {
  return one<ActiveRun & { started_at: string | null }>(
    `select id, version_id, attempt, status, started_at
       from provenance.extraction_runs
      where version_id = $1 and status in ('queued', 'running')
      order by attempt desc
      limit 1`,
    [versionId]
  );
}
