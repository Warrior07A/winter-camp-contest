import { createServer } from "node:http";
import { createApp } from "./app.js";
import { env } from "./env.js";
import { logger } from "./logger.js";
import { checkDatabase, closeDatabase, migrate } from "./db/index.js";
import { ensureStorage } from "./storage.js";
import { loadFieldConfig } from "./fields.js";
import { seedFixtures } from "./services/seed.js";
import { recoverOnBoot, startReconciler, stopReconciler } from "./reconciler.js";
import { startWorker, stopWorker } from "./worker.js";
import { closeQueue } from "./queue.js";

const log = logger("boot");
const app = createApp();
const server = createServer(app);

async function main(): Promise<void> {
  log.info(`starting (${env.nodeEnv})`);
  await migrate();
  await checkDatabase();
  await ensureStorage();
  const types = loadFieldConfig();
  log.info(`loaded ${types.size} document types from expected-fields.json`);

  if (!env.groqApiKey) {
    log.warn("GROQ_API_KEY is missing — extraction jobs will fail visibly until it is configured.");
  }

  if (env.autoSeed) {
    try {
      const seeded = await seedFixtures();
      if (seeded.documents || seeded.versions) {
        log.info(`seeded ${seeded.documents} document(s) and ${seeded.versions} version(s)`);
      }
    } catch (error) {
      log.warn(`seeding skipped: ${(error as Error).message}`);
    }
  }

  // Recovery runs before the worker starts so a killed process's runs are not
  // silently left "running" forever.
  await recoverOnBoot();

  startWorker();
  startReconciler();

  await new Promise<void>((resolve) => {
    server.listen(env.port, resolve);
  });
  log.info(`API listening on http://localhost:${env.port}`);
  log.info(`web UI (dev): ${env.webOrigin}  ·  websocket-free polling every few seconds in the UI`);
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, shutting down`);
  stopReconciler();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    setTimeout(resolve, 3000).unref();
  });
  await stopWorker();
  await closeQueue();
  await closeDatabase().catch(() => undefined);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  log.error("unhandled rejection", reason);
});

main().catch((error) => {
  log.error("failed to start", (error as Error).stack ?? error);
  process.exit(1);
});
