import dotenv from "dotenv";
import path from "node:path";
import fs from "node:fs";

const cwd = process.cwd();
const apiRoot = cwd.endsWith(`${path.sep}api`) ? cwd : path.resolve(cwd, "api");

// Load api/.env from the working directory, then the repo root .env as a fallback.
dotenv.config();
const rootEnv = path.resolve(apiRoot, "..", ".env");
if (fs.existsSync(rootEnv)) dotenv.config({ path: rootEnv, override: false });

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return !["0", "false", "no", "off"].includes(raw.toLowerCase());
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required. Copy api/.env.example to api/.env and fill it in.");
  process.exit(1);
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: int("PORT", 4000),
  databaseUrl,
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  groqApiKey: process.env.GROQ_API_KEY ?? "",
  groqModel: process.env.GROQ_MODEL ?? "openai/gpt-oss-120b",
  groqBaseUrl: process.env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1",
  llmTimeoutMs: int("LLM_TIMEOUT_MS", 90_000),
  llmMaxAttempts: int("LLM_MAX_ATTEMPTS", 3),
  // Dev-only knob used to demonstrate crash/flush recovery; 0 in normal use.
  llmExtraDelayMs: int("LLM_EXTRA_DELAY_MS", 0),
  staleExtractionMs: int("STALE_EXTRACTION_MS", 90_000),
  maxAutoRecoveries: int("MAX_AUTO_RECOVERIES", 3),
  workerConcurrency: int("WORKER_CONCURRENCY", 2),
  autoSeed: bool("AUTO_SEED", true),
  fixturesDir: path.resolve(process.env.FIXTURES_DIR ?? path.resolve(apiRoot, "..", "fixtures")),
  storageDir: path.resolve(process.env.STORAGE_DIR ?? path.resolve(apiRoot, "storage")),
  webDistDir: path.resolve(process.env.WEB_DIST_DIR ?? path.resolve(apiRoot, "..", "web", "dist")),
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
};

export const paths = { apiRoot };
