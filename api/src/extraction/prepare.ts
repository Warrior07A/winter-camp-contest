import type { TypeConfig } from "../fields.js";
import type { RawField } from "./llm.js";
import { evidenceHash, locateEvidence } from "./evidence.js";

export type PreparedValue = {
  fieldKey: string;
  fieldLabel: string;
  displayOrder: number;
  extractedValue: string | null;
  isGap: boolean;
  gapCode: string | null;
  gapReason: string | null;
  evidenceQuote: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  evidenceHash: string | null;
};

function shorten(value: string, length = 160): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > length ? `${clean.slice(0, length - 1)}…` : clean;
}

export function prepareValues(config: TypeConfig, text: string, rawFields: RawField[]): PreparedValue[] {
  const byKey = new Map<string, RawField>();
  for (const field of rawFields) {
    if (!config.fieldByKey.has(field.key)) continue;
    if (!byKey.has(field.key)) byKey.set(field.key, field);
  }

  return config.fields.map((field) => {
    const raw = byKey.get(field.key);
    const base = {
      fieldKey: field.key,
      fieldLabel: field.label,
      displayOrder: field.order,
      evidenceQuote: null,
      evidenceStart: null,
      evidenceEnd: null,
      evidenceHash: null,
    };

    if (!raw || raw.value === null || !raw.value.trim()) {
      const modelReason = raw?.reason?.trim();
      return {
        ...base,
        extractedValue: null,
        isGap: true,
        gapCode: modelReason ? "not_found" : "not_returned",
        gapReason:
          modelReason && modelReason.length > 0
            ? shorten(modelReason, 300)
            : "The model did not return this field.",
      };
    }

    const value = raw.value.trim();

    if (!raw.evidence || !raw.evidence.trim()) {
      return {
        ...base,
        extractedValue: null,
        isGap: true,
        gapCode: "missing_evidence",
        gapReason: "The model returned a value but did not provide a supporting quote.",
      };
    }

    const located = locateEvidence(text, raw.evidence, value);
    if (!located) {
      return {
        ...base,
        extractedValue: null,
        isGap: true,
        gapCode: "evidence_not_found",
        gapReason: `The quoted evidence does not appear verbatim in this version's text: "${shorten(
          raw.evidence
        )}"`,
      };
    }

    return {
      ...base,
      extractedValue: value,
      isGap: false,
      gapCode: null,
      gapReason: null,
      evidenceQuote: located.quote,
      evidenceStart: located.start,
      evidenceEnd: located.end,
      evidenceHash: evidenceHash(located.quote),
    };
  });
}
