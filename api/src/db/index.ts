import pg from "pg";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { SCHEMA_SQL } from "./schema.js";

const log = logger("db");

const { Pool } = pg;

function connectionConfig(): pg.PoolConfig {
  const url = new URL(env.databaseUrl);
  const sslmode = url.searchParams.get("sslmode");
  // Neon and most hosted providers require TLS. Local Postgres usually has no sslmode.
  const ssl = sslmode && sslmode !== "disable" ? { rejectUnauthorized: false } : undefined;
  return {
    connectionString: env.databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ssl,
  };
}

export const pool = new Pool(connectionConfig());

pool.on("error", (error) => {
  log.error("idle client error", error.message);
});

export type DbClient = pg.PoolClient;

// Neon's pooled endpoint rejects `options=-c search_path=...` as a startup
// parameter, and a fire-and-forget query in `pool.on('connect')` can race the
// first real query. So each connection gets an awaited, exactly-once SET.
const initialized = new WeakSet<object>();

async function acquire(): Promise<DbClient> {
  const client = await pool.connect();
  if (!initialized.has(client)) {
    // A pooled connection can be closed by the provider mid-flight (Neon
    // recycles connections aggressively). Without a listener, that emits an
    // unhandled 'error' event and takes the whole process down. The query
    // promise still rejects with the same error, so log and let it propagate.
    client.on("error", (error) => log.warn(`connection error: ${error.message}`));
    await client.query("set search_path to provenance, public");
    initialized.add(client);
  }
  return client;
}

async function run<T extends pg.QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<pg.QueryResult<T>> {
  const client = await acquire();
  try {
    return await client.query<T>(text, params);
  } finally {
    client.release();
  }
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<pg.QueryResult<T>> {
  return run<T>(text, params);
}

export async function one<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<T | null> {
  const result = await run<T>(text, params);
  return result.rows[0] ?? null;
}

export async function many<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<T[]> {
  const result = await run<T>(text, params);
  return result.rows;
}

export async function withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
  const client = await acquire();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      // connection may already be gone
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Migrations are additive and idempotent. An advisory lock keeps two API processes
 * from racing if the app is deployed in more than one replica.
 */
export async function migrate(): Promise<void> {
  const client = await acquire();
  try {
    await client.query("select pg_advisory_lock(918273645)");
    await client.query(SCHEMA_SQL);
    log.info("schema ready");
  } finally {
    try {
      await client.query("select pg_advisory_unlock(918273645)");
    } finally {
      client.release();
    }
  }
}

export async function checkDatabase(): Promise<void> {
  const result = await query<{ ok: number }>("select 1 as ok");
  if (result.rows[0]?.ok !== 1) throw new Error("database check failed");
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}
