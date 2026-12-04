import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { env } from "./env.js";
import { logger } from "./logger.js";
import { query } from "./db/index.js";

const log = logger("queue");

export const QUEUE_NAME = "provenance-extraction";

export function createRedis(): Redis {
  const redis = new Redis(env.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    retryStrategy: (times) => Math.min(times * 500, 5000),
  });
  redis.on("error", (error) => log.warn(`redis: ${error.message}`));
  return redis;
}

const queueConnection = createRedis();

export const extractionQueue = new Queue(QUEUE_NAME, {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  },
});

extractionQueue.on("error", (error) => log.warn(`queue: ${error.message}`));

export function jobIdForRun(runId: string): string {
  // BullMQ custom job ids may not contain ":".
  return `run-${runId}`;
}

/**
 * Enqueues a run that already exists in Postgres. Enqueue failures are deliberately
 * non-fatal: the version and run stay in the database, and the reconciler will
 * enqueue them once Redis is available again.
 *
 * The await is bounded: an unreachable Redis (commands buffered while offline)
 * must never hold an upload request open. If the enqueue does not land in time,
 * the reconciler re-adds it on its next pass.
 */
const ENQUEUE_TIMEOUT_MS = 1500;

export async function enqueueRun(runId: string): Promise<boolean> {
  if (queueConnection.status === "end" || queueConnection.status === "close") {
    log.warn(`redis is ${queueConnection.status}; deferring run ${runId} to the reconciler`);
    return false;
  }
  try {
    const job = await Promise.race([
      extractionQueue.add(
        "extract",
        { runId },
        { jobId: jobIdForRun(runId), attempts: 1, removeOnComplete: true, removeOnFail: true }
      ),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`enqueue timed out after ${ENQUEUE_TIMEOUT_MS}ms`)),
          ENQUEUE_TIMEOUT_MS
        );
        timer.unref();
      }),
    ]);
    await query(`update provenance.extraction_runs set job_id = $2, updated_at = now() where id = $1`, [runId, job.id ?? null]);
    return true;
  } catch (error) {
    log.warn(`could not enqueue run ${runId} (will be retried by the reconciler): ${(error as Error).message}`);
    return false;
  }
}

export async function closeQueue(): Promise<void> {
  await extractionQueue.close().catch(() => undefined);
  await queueConnection.quit().catch(() => undefined);
}
