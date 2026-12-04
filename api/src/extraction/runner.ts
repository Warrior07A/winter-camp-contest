import { env } from "../env.js";
import { logger } from "../logger.js";
import { withTransaction, query, one } from "../db/index.js";
import { requireTypeConfig } from "../fields.js";
import { extractWithLlm } from "./llm.js";
import { parsePdfText } from "./pdf.js";
import { prepareValues } from "./prepare.js";
import { persistVersionValues } from "./carry.js";

const log = logger("extract");

/** Thrown when a recovery pass has already reassigned this run to another attempt. */
class RunSupersededError extends Error {
  constructor(runId: string) {
    super(`run ${runId} is no longer the active attempt`);
    this.name = "RunSupersededError";
  }
}

type RunRow = {
  id: string;
  version_id: string;
  attempt: number;
  status: string;
};

type VersionRow = {
  id: string;
  document_id: string;
  version_number: number;
  filename: string;
  storage_path: string;
  parsed_text: string | null;
  status: string;
  error: string | null;
};

type DocumentRow = {
  id: string;
  type: string;
  title: string;
  current_version_id: string | null;
};

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 4000 ? `${message.slice(0, 3997)}...` : message;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function claimRun(runId: string): Promise<boolean> {
  const result = await query(
    `update provenance.extraction_runs
        set status = 'running', started_at = now(), updated_at = now()
      where id = $1 and status = 'queued'
      returning id`,
    [runId]
  );
  return result.rowCount === 1;
}

async function syncDocumentStatus(clientId: string): Promise<void> {
  await query(
    `update provenance.documents d
        set status = v.status, last_error = v.error, updated_at = now()
       from provenance.document_versions v
      where d.id = $1 and d.current_version_id = v.id`,
    [clientId]
  );
}

/**
 * A newer version must not extract before an older one, otherwise carry-over would
 * race the previous version's values. Jobs poll here rather than failing; the
 * reconciler and DB status keep them recoverable across restarts.
 */
async function waitForEarlierVersions(documentId: string, versionNumber: number): Promise<void> {
  const deadline = Date.now() + 15 * 60 * 1000;
  let announced = false;

  for (;;) {
    const row = await one<{ count: string }>(
      `select count(*)::text as count
         from provenance.document_versions
        where document_id = $1
          and version_number < $2
          and status in ('queued', 'extracting')`,
      [documentId, versionNumber]
    );
    if (!row || row.count === "0") return;
    if (Date.now() > deadline) {
      log.warn(
        `v${versionNumber} waited 15m for an earlier version; proceeding without guaranteed carry-over`
      );
      return;
    }
    if (!announced) {
      announced = true;
      log.info(`v${versionNumber} queued behind an earlier version for document ${documentId}`);
    }
    await sleep(1000);
  }
}

export async function processExtraction(runId: string): Promise<void> {
  if (!(await claimRun(runId))) {
    log.debug(`run ${runId} was already claimed or is no longer queued`);
    return;
  }

  const run = await one<RunRow>(`select * from provenance.extraction_runs where id = $1`, [runId]);
  if (!run) {
    log.warn(`run ${runId} disappeared`);
    return;
  }

  const version = await one<VersionRow>(`select * from provenance.document_versions where id = $1`, [run.version_id]);
  if (!version) {
    await query(
      `update provenance.extraction_runs set status = 'failed', error = 'Version no longer exists', finished_at = now() where id = $1`,
      [runId]
    );
    return;
  }

  const document = await one<DocumentRow>(`select * from provenance.documents where id = $1`, [version.document_id]);
  if (!document) {
    await query(
      `update provenance.extraction_runs set status = 'failed', error = 'Document no longer exists', finished_at = now() where id = $1`,
      [runId]
    );
    return;
  }

  if (version.status === "extracted") {
    await query(
      `update provenance.extraction_runs
          set status = 'skipped', error = 'This version is already extracted.', finished_at = now(), updated_at = now()
        where id = $1`,
      [runId]
    );
    return;
  }

  // Heartbeat covers the wait phase too, so a queued-behind job is not mistaken
  // for a dead one.
  const heartbeat = setInterval(() => {
    void query(`update provenance.document_versions set heartbeat_at = now() where id = $1`, [version.id]).catch(() => undefined);
  }, 7000);
  heartbeat.unref();

  let prompt: string | null = null;
  let rawResponse: unknown = null;
  let model: string | null = null;

  try {
    await waitForEarlierVersions(version.document_id, version.version_number);

    const claimed = await query(
      `update provenance.document_versions
          set status = 'extracting', error = null, heartbeat_at = now(),
              extraction_started_at = coalesce(extraction_started_at, now()), updated_at = now()
        where id = $1 and status in ('queued', 'extracting')
        returning id`,
      [version.id]
    );
    if (claimed.rowCount !== 1) {
      throw new Error("This version is no longer in a queued state.");
    }
    await syncDocumentStatus(version.document_id);

    let text = version.parsed_text;
    if (!text) {
      log.info(`parsing PDF for v${version.version_number} of ${document.title}`);
      text = await parsePdfText(version.storage_path);
      await query(`update provenance.document_versions set parsed_text = $2, updated_at = now() where id = $1`, [
        version.id,
        text,
      ]);
    }

    const config = requireTypeConfig(document.type);
    log.info(`extracting v${version.version_number} of "${document.title}" with ${env.groqModel}`);

    const llm = await extractWithLlm(config, text);
    prompt = llm.prompt;
    rawResponse = llm.rawResponse;
    model = llm.model;

    const prepared = prepareValues(config, text, llm.parsed);

    const previousVersion = await one<{ id: string }>(
      `select id
         from provenance.document_versions
        where document_id = $1
          and version_number < $2
          and status = 'extracted'
        order by version_number desc
        limit 1`,
      [version.document_id, version.version_number]
    );

    const result = await withTransaction(async (client) => {
      // Fencing check: if this run was already recovered/superseded (e.g. a
      // reconciler requeued it after a Redis flush), discard this attempt's work
      // instead of double-writing values. SELECT ... FOR UPDATE serialises with
      // the reconciler's status update on the same row.
      const owned = await client.query<{ id: string }>(
        `select id from provenance.extraction_runs where id = $1 and status = 'running' for update`,
        [runId]
      );
      if (owned.rowCount !== 1) throw new RunSupersededError(runId);

      const persisted = await persistVersionValues(client, {
        documentId: version.document_id,
        versionId: version.id,
        previousVersionId: previousVersion?.id ?? null,
        newText: text,
        values: prepared,
      });

      await client.query(
        `update provenance.document_versions
            set status = 'extracted', error = null, parsed_text = $2,
                llm_model = $3, llm_prompt = $4, llm_response = $5::jsonb,
                extraction_finished_at = now(), heartbeat_at = null, updated_at = now()
          where id = $1`,
        [version.id, text, model, prompt, JSON.stringify(rawResponse)]
      );

      await client.query(
        `update provenance.documents d
            set status = 'extracted', last_error = null, updated_at = now()
           from provenance.document_versions v
          where d.id = $1 and d.current_version_id = $2 and v.id = $2`,
        [version.document_id, version.id]
      );

      await client.query(
        `update provenance.extraction_runs
            set status = 'succeeded', error = null, llm_model = $2, prompt = $3,
                raw_response = $4::jsonb, finished_at = now(), updated_at = now()
          where id = $1 and status = 'running'`,
        [runId, model, prompt, JSON.stringify(rawResponse)]
      );

      return persisted;
    });

    log.info(
      `v${version.version_number} extracted: ${result.insertedOrUpdated} fields, ` +
        `${result.carried} carried over, ${result.pending} pending, ${result.gaps} gaps`
    );
  } catch (error) {
    if (error instanceof RunSupersededError) {
      log.warn(`run ${runId} was superseded by recovery; discarding its result`);
      return;
    }

    const message = errorMessage(error);
    log.error(`extraction failed for v${version.version_number} of "${document.title}": ${message}`);

    await withTransaction(async (client) => {
      // Only the attempt that still owns the run may record the failure and mark
      // the version failed. Otherwise a recovered, superseded attempt would stomp
      // the newer attempt's in-flight state.
      const claimed = await client.query<{ id: string }>(
        `update provenance.extraction_runs
            set status = 'failed', error = $2, llm_model = coalesce($3, llm_model),
                prompt = coalesce($4, prompt),
                raw_response = coalesce($5::jsonb, raw_response),
                finished_at = now(), updated_at = now()
          where id = $1 and status = 'running'
          returning id`,
        [runId, message, model, prompt, rawResponse === null ? null : JSON.stringify(rawResponse)]
      );
      if (claimed.rowCount !== 1) {
        log.warn(`run ${runId} was superseded; not marking the version failed`);
        return;
      }

      await client.query(
        `update provenance.document_versions
            set status = 'failed', error = $2, heartbeat_at = null,
                extraction_finished_at = now(), updated_at = now(),
                llm_prompt = coalesce($3, llm_prompt),
                llm_response = coalesce($4::jsonb, llm_response)
          where id = $1 and status <> 'extracted'`,
        [version.id, message, prompt, rawResponse === null ? null : JSON.stringify(rawResponse)]
      );

      const current = await client.query<{ status: string; error: string | null }>(
        `select v.status, v.error
           from provenance.document_versions v
           join provenance.documents d on d.current_version_id = v.id
          where d.id = $1`,
        [version.document_id]
      );
      const statusRow = current.rows[0];
      if (statusRow) {
        await client.query(`update provenance.documents set status = $2, last_error = $3, updated_at = now() where id = $1`, [
          version.document_id,
          statusRow.status,
          statusRow.error,
        ]);
      }
    });
  } finally {
    clearInterval(heartbeat);
    // Do not blindly null the heartbeat here: a superseded attempt must not erase
    // the liveness signal of the newer attempt that owns the version now. The
    // success and failure paths clear it themselves.
  }
}
