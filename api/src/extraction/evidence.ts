import crypto from "node:crypto";

/**
 * Builds a normalized copy of the source text and a map from every normalized
 * character back to its original index. We use this to (a) tolerate PDF layout
 * artefacts when matching the model's quote and (b) snap the stored quote to a
 * literal substring of the parsed document text. That second part matters: the
 * database must never contain a quote that is not verbatim in the source.
 */
export function normalizeWithMap(input: string): { text: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  let previousWasSpace = false;

  const replacements: Record<string, string> = {
    "\u2018": "'",
    "\u2019": "'",
    "\u201a": "'",
    "\u201b": "'",
    "\u201c": '"',
    "\u201d": '"',
    "\u201e": '"',
    "\u2013": "-",
    "\u2014": "-",
    "\u2015": "-",
    "\u2212": "-",
    "\u00a0": " ",
    "\u202f": " ",
    "\u2007": " ",
    "\u2026": "...",
    "\u00b7": ".",
  };

  const pushChar = (char: string, originalIndex: number) => {
    for (let i = 0; i < char.length; i += 1) {
      chars.push(char[i]!);
      map.push(originalIndex);
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    let char = input[i]!;
    const code = char.charCodeAt(0);

    // Drop zero-width and formatting characters that PDF extraction sometimes emits.
    if (code === 0x200b || code === 0x200c || code === 0x200d || code === 0xfeff || code === 0x00ad) {
      continue;
    }

    char = replacements[char] ?? char;

    if (/\s/.test(char)) {
      if (!previousWasSpace) {
        pushChar(" ", i);
        previousWasSpace = true;
      }
      continue;
    }

    const lowered = char.toLowerCase();
    if (lowered.length === 1) char = lowered;

    pushChar(char, i);
    previousWasSpace = false;
  }

  return { text: chars.join("").trim(), map };
}

export function normalizeForCompare(input: string): string {
  return normalizeWithMap(input).text.trim();
}

/** A stable signature of the evidence, insensitive to layout and case. */
export function evidenceHash(quote: string): string {
  return crypto.createHash("sha256").update(normalizeForCompare(quote)).digest("hex");
}

export type LocatedEvidence = {
  quote: string;
  start: number;
  end: number;
};

/**
 * Finds the quote in the source text.
 * 1. Fast path: exact substring, which is the strongest possible match.
 * 2. Fallback: match on normalized text (whitespace/typographic normalization),
 *    then snap the stored quote back to the exact original substring.
 *
 * Before failing, we also try ellipsis-delimited segments of the quote. Models
 * sometimes abbreviate a passage ("first sentence ... last sentence") or append a
 * trailing "..." when they truncate. Each segment is still validated as a literal
 * substring, so the stored quote remains verbatim; we simply choose the longest
 * segment that actually exists in the document.
 */
export function locateEvidence(text: string, rawQuote: string, value?: string | null): LocatedEvidence | null {
  const mustInclude =
    value && normalizeForCompare(text).includes(normalizeForCompare(value)) ? normalizeForCompare(value) : null;

  const candidates = quoteCandidates(rawQuote);
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    // Only the full quote is taken at face value. A shortened segment must still
    // contain the extracted value when that value is literally present, otherwise
    // we would attach evidence that does not support the value.
    if (index > 0 && mustInclude && !normalizeForCompare(candidate).includes(mustInclude)) continue;
    const found = findInText(text, candidate);
    if (found) return found;
  }
  return null;
}

function quoteCandidates(rawQuote: string): string[] {
  const quote = rawQuote.trim();
  if (!quote) return [];

  const candidates = [quote];
  const ellipsis = /\s*(?:\.\.\.|\u2026)\s*/;
  if (ellipsis.test(quote)) {
    const segments = quote
      .split(ellipsis)
      .map((segment) => segment.trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    candidates.push(...segments);
  }
  return [...new Set(candidates)];
}

function findInText(text: string, rawQuote: string): LocatedEvidence | null {
  const quote = rawQuote.trim();
  if (!quote) return null;

  const exact = text.indexOf(quote);
  if (exact >= 0) {
    return { quote: text.slice(exact, exact + quote.length), start: exact, end: exact + quote.length };
  }

  const normalizedText = normalizeWithMap(text);
  const normalizedQuote = normalizeWithMap(quote).text;
  if (!normalizedQuote) return null;

  const index = normalizedText.text.indexOf(normalizedQuote);
  if (index < 0) return null;

  const start = normalizedText.map[index];
  const last = normalizedText.map[index + normalizedQuote.length - 1];
  if (start === undefined || last === undefined) return null;

  return { quote: text.slice(start, last + 1), start, end: last + 1 };
}
