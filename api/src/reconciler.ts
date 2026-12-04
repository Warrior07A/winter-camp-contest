import { env } from "./env.js";
import { logger } from "./logger.js";
import { query, many, one } from "./db/index.js";
import { extractionQueue, jobIdForRun } from "./queue.js";
import { ensureActiveRun, ensureExtraction } from "./runs.js";

const log = logger("reconciler");

type VersionStatusRow = {
  id: string;
  document_id: string;
  version_number: number;
  status: string;
  heartbeat_at: string | null;
};

type UnfinishedVersion = VersionStatusRow & { status: "queued" | "extracting" };

type Run = {
  id: string;
  version_id: string;
  attempt: number;
  status: "queued" | "running";
};

async function markVersionQueued(versionId: string): Promise<void> {
  await query(
    `update provenance.document_versions
        set status = 'queued', error = null, heartbeat_at = null, updated_at = now()
      where id = $1 and status <> 'extracted'`,
    [versionId]
  );
}

async function recoverInterrupted(version: UnfinishedVersion, run: Run, reason: string): Promise<void> {
  // Claim the run before changing anything else. If another actor (the worker
  // itself, or a concurrent reconciler) already finished it, rowCount is 0 and we
  // must not requeue a version that is no longer in flight.
  const claimed = await query(
    `update provenance.extraction_runs
        set status = 'failed', error = $2, finished_at = now(), updated_at = now()
      where id = $1 and status = 'running'
      returning id`,
    [run.id, reason]
  );
  if (claimed.rowCount !== 1) {
    log.debug(`run ${run.id} was completed by another actor; skipping recovery`);
    return;
  }

  if (run.attempt >= env.maxAutoRecoveries) {
    log.warn(`version ${version.id} exceeded automatic recovery limit; leaving it failed`);
    await query(
      `update provenance.document_versions
          set status = 'failed', error = $2, heartbeat_at = null, updated_at = now()
        where id = $1 and status <> 'extracted'`,
      [version.id, "Extraction was interrupted repeatedly. Use Retry to run it again."]
    );
    return;
  }

  log.warn(`recovering interrupted extraction for version ${version.id} (attempt ${run.attempt}): ${reason}`);
  await markVersionQueued(version.id);
  await ensureExtraction(version.id);
}

/**
 * Postgres is the source of truth. This loop compares it with Redis and repairs
 * drift: missing jobs, dead workers, and documents whose visible status fell out
 * of sync. It is safe to run repeatedly and after a Redis FLUSHALL.
 */
export async function reconcileOnce(): Promise<void> {
  const versions = await many<UnfinishedVersion>(
    `select id, document_id, version_number, status, heartbeat_at::text as heartbeat_at
       from provenance.document_versions
      where status in ('queued', 'extracting')`
  );

  for (const version of versions) {
    const run = await one<Run>(
      `select id, version_id, attempt, status
         from provenance.extraction_runs
        where version_id = $1 and status in ('queued', 'running')
        order by attempt desc
        limit 1`,
      [version.id]
    );

    if (!run) {
      if (version.status === "extracting") {
        log.warn(`version ${version.id} is extracting with no active run; requeueing`);
        await markVersionQueued(version.id);
      }
      await ensureExtraction(version.id);
      continue;
    }

    if (run.status === "queued") {
      // If Redis lost the job (flush, crash between commit and add), put it back.
      try {
        const job = await extractionQueue.getJob(jobIdForRun(run.id));
        if (!job) await ensureExtraction(version.id);
      } catch (error) {
        log.warn(`could not inspect Redis for run ${run.id}: ${(error as Error).message}`);
      }
      continue;
    }

    // Run is "running" from Postgres's point of view. Is a worker still on it?
    const heartbeatAge = version.heartbeat_at ? Date.now() - new Date(version.heartbeat_at).getTime() : Infinity;
    const stale = heartbeatAge > env.staleExtractionMs;
    let reason: string | null = null;
    try {
      const job = await extractionQueue.getJob(jobIdForRun(run.id));
      if (!job) {
        // A Redis FLUSHALL removes the job while a live worker may still hold it
        // in memory and finish normally. Only declare it lost once the durable
        // heartbeat stops — that is the signal that the worker is truly gone.
        if (stale) reason = "The Redis job disappeared and the extraction heartbeat stopped.";
      } else {
        const state = await job.getState();
        if (state === "failed" || state === "completed") {
          reason = `The Redis job ended in state "${state}" without the database recording completion.`;
        }
      }
    } catch (error) {
      log.warn(`could not inspect Redis for run ${run.id}: ${(error as Error).message}`);
      continue;
    }

    if (!reason && stale) {
      reason = `No extraction heartbeat for ${Math.round(heartbeatAge / 1000)}s.`;
    }

    if (reason) {
      await recoverInterrupted(version, run, reason);
    }
  }

  // Keep the document's visible status identical to its current version.
  await query(
    `update provenance.documents d
        set status = v.status, last_error = v.error, updated_at = now()
       from provenance.document_versions v
      where d.current_version_id = v.id
        and (d.status <> v.status or d.last_error is distinct from v.error)`
  );
}

/**
 * Called once before the worker starts. A single-process deployment can safely
 * declare every previously-running extraction interrupted at boot; the durable
 * run rows record what happened, and the version is requeued.
 */
export async function recoverOnBoot(): Promise<void> {
  const running = await many<Run>(
    `select id, version_id, attempt, status from provenance.extraction_runs where status = 'running'`
  );

  for (const run of running) {
    await query(
      `update provenance.extraction_runs
          set status = 'failed', error = 'Worker process stopped before extraction completed.',
              finished_at = now(), updated_at = now()
        where id = $1 and status = 'running'`,
      [run.id]
    );

    const version = await one<VersionStatusRow>(
      `select id, document_id, version_number, status, heartbeat_at::text as heartbeat_at
         from provenance.document_versions where id = $1`,
      [run.version_id]
    );
    if (!version || version.status === "extracted") continue;

    if (run.attempt >= env.maxAutoRecoveries) {
      await query(
        `update provenance.document_versions
            set status = 'failed', error = $2, heartbeat_at = null, updated_at = now()
          where id = $1 and status <> 'extracted'`,
        [version.id, "Extraction was interrupted repeatedly. Use Retry to run it again."]
      );
    } else {
      await markVersionQueued(version.id);
      log.info(`requeueing interrupted version ${version.id} after restart`);
    }
  }

  // Any version still marked extracting has no live worker now.
  await query(
    `update provenance.document_versions
        set status = 'queued', heartbeat_at = null, updated_at = now()
      where status = 'extracting'`
  );
}

let timer: NodeJS.Timeout | null = null;

export function startReconciler(): void {
  if (timer) return;
  void reconcileOnce().catch((error) => log.error("initial reconcile failed", (error as Error).message));
  timer = setInterval(() => {
    void reconcileOnce().catch((error) => log.error("reconcile failed", (error as Error).message));
  }, 10_000);
  timer.unref();
}

export function stopReconciler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
