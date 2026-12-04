import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { env } from "./env.js";

export class InvalidPdfError extends Error {}

export async function ensureStorage(): Promise<void> {
  await fs.mkdir(env.storageDir, { recursive: true });
}

export function sha256(buffer: Buffer | string): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function assertPdf(buffer: Buffer): void {
  if (!buffer || buffer.length < 5) throw new InvalidPdfError("The uploaded file is empty.");
  const header = buffer.subarray(0, 1024).toString("latin1");
  if (!header.includes("%PDF-")) {
    throw new InvalidPdfError("The uploaded file is not a PDF (missing %PDF- header).");
  }
}

export async function storePdf(
  buffer: Buffer,
  documentId: string,
  versionNumber: number,
  sha: string
): Promise<string> {
  const directory = path.join(env.storageDir, documentId);
  await fs.mkdir(directory, { recursive: true });
  const filePath = path.join(directory, `v${versionNumber}-${sha.slice(0, 12)}.pdf`);
  await fs.writeFile(filePath, buffer);
  return filePath;
}

export async function removeStoredFile(filePath: string): Promise<void> {
  await fs.rm(filePath, { force: true }).catch(() => undefined);
}
