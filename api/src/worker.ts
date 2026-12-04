import { Worker } from "bullmq";
import { env } from "./env.js";
import { logger } from "./logger.js";
import { createRedis, QUEUE_NAME } from "./queue.js";
import { processExtraction } from "./extraction/runner.js";

const log = logger("worker");

let worker: Worker | null = null;
let connection: ReturnType<typeof createRedis> | null = null;

export function startWorker(): void {
  if (worker) return;
  connection = createRedis();
  worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      const runId = (job.data as { runId?: string }).runId;
      if (!runId) throw new Error("Job is missing a runId");
      await processExtraction(runId);
    },
    {
      connection,
      // At least two slots are needed: a newer version's job waits for the older
      // version's job, which must be able to run at the same time.
      concurrency: Math.max(2, env.workerConcurrency),
    }
  );

  worker.on("failed", (job, error) => {
    log.error(`job ${job?.id ?? "?"} failed: ${error.message}`);
  });
  worker.on("error", (error) => {
    log.warn(`worker: ${error.message}`);
  });
  worker.on("ready", () => log.info(`listening on "${QUEUE_NAME}" (concurrency ${Math.max(2, env.workerConcurrency)})`));
}

export async function stopWorker(): Promise<void> {
  if (worker) {
    await worker.close().catch(() => undefined);
    worker = null;
  }
  if (connection) {
    await connection.quit().catch(() => undefined);
    connection = null;
  }
}
