import fs from "node:fs/promises";
import { PDFParse } from "pdf-parse";

export class PdfTextError extends Error {}

/**
 * pdf-parse 2.x wraps pdf.js. We ask for plain text with blank lines between pages.
 * The parsed text is persisted per version, so evidence validation and the review
 * UI always work against the exact text that was extracted.
 */
export async function parsePdfText(filePath: string): Promise<string> {
  let data: Buffer;
  try {
    data = await fs.readFile(filePath);
  } catch (error) {
    throw new PdfTextError(`Could not read the stored PDF: ${(error as Error).message}`);
  }

  const parser = new PDFParse({ data });
  try {
    const result = await parser.getText({ pageJoiner: "\n\n" });
    const text = result.text.replace(/\u0000/g, "").replace(/[ \t]+\n/g, "\n").trim();
    if (!text) {
      throw new PdfTextError(
        "The PDF contains no extractable text. It may be a scanned image; OCR is not enabled."
      );
    }
    return text;
  } catch (error) {
    if (error instanceof PdfTextError) throw error;
    throw new PdfTextError(`Could not parse the PDF: ${(error as Error).message}`);
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}
