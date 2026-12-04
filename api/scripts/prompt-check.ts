/**
 * Prints a raw extraction for one fixture, without touching the database.
 * Useful for tuning the prompt.  npx tsx scripts/prompt-check.ts lease lease-excerpt-001.pdf
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePdfText } from "../src/extraction/pdf.js";
import { extractWithLlm } from "../src/extraction/llm.js";
import { requireTypeConfig } from "../src/fields.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const [type = "invoice", file = "invoice-001.pdf"] = process.argv.slice(2);
const fixture = path.resolve(here, "..", "..", "fixtures", "documents", file);

const text = await parsePdfText(fixture);
const config = requireTypeConfig(type);
const result = await extractWithLlm(config, text);

for (const field of result.parsed) {
  const marker = field.value === null ? "GAP" : "   ";
  console.log(`${marker} ${field.key.padEnd(24)} | ${(field.value ?? field.reason ?? "").slice(0, 90)}`);
}
console.log(`\n${result.parsed.filter((f) => f.value === null).length} gap(s), ${result.parsed.length} fields, ${result.durationMs}ms`);
