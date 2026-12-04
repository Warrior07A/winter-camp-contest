import { migrate, closeDatabase } from "./db/index.js";
import { ensureStorage } from "./storage.js";
import { loadFieldConfig } from "./fields.js";
import { seedFixtures } from "./services/seed.js";
import { closeQueue } from "./queue.js";
import { logger } from "./logger.js";

const log = logger("seed-cli");

async function main() {
  await migrate();
  await ensureStorage();
  loadFieldConfig();
  const result = await seedFixtures();
  log.info(
    `seed complete: ${result.documents} new document(s), ${result.versions} new version(s), ${result.skipped} skipped`
  );
  log.info("Only version 1 is seeded. Upload invoice-001.v2.pdf through the UI/API to test carry-over.");
}

main()
  .catch((error) => {
    log.error("seed failed", (error as Error).stack ?? error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeQueue();
    await closeDatabase().catch(() => undefined);
  });
