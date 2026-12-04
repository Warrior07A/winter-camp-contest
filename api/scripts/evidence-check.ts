/**
 * Focused checks for evidence matching. Run with:
 *   cd api && npx tsx scripts/evidence-check.ts
 */
import { locateEvidence, normalizeForCompare } from "../src/extraction/evidence.js";

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

const text =
  "COMMERCIAL LEASE AGREEMENT\n" +
  "401 North Wabash Avenue, Chicago, Illinois 60611\n" +
  "This Commercial Lease Agreement (this \u201cLease\u201d) is entered into as of 1 February 2026.\n" +
  "The rentable area is approximately 8,450 rentable square feet.\n" +
  "\nPage 2\n" +
  "Tenant shall have no parking spaces under this Lease.";

function main(): void {
  const exact = locateEvidence(text, "401 North Wabash Avenue, Chicago, Illinois 60611");
  check("exact substring matches", exact?.start === text.indexOf("401 North Wabash"));
  check("stored quote is the literal slice",
    exact?.quote === "401 North Wabash Avenue, Chicago, Illinois 60611");

  const newlineJoin = locateEvidence(
    text,
    "401 North Wabash Avenue, Chicago, Illinois 60611 This Commercial Lease Agreement"
  );
  check("quote spanning a newline matches after normalization", newlineJoin !== null);
  check("normalized match snaps back to literal text",
    newlineJoin?.quote === "401 North Wabash Avenue, Chicago, Illinois 60611\nThis Commercial Lease Agreement");

  const curly = locateEvidence(text, 'This Commercial Lease Agreement (this "Lease")');
  check("straight quotes match curly quotes in the source", curly !== null);

  const trailingEllipsis = locateEvidence(
    text,
    "401 North Wabash Avenue, Chicago, Illinois 60611 This Commercial Lease Agreement (this \u201cLease\u201d) is entered into ...",
    "401 North Wabash Avenue, Chicago, Illinois 60611"
  );
  check("trailing ellipsis is tolerated when a segment is verbatim", trailingEllipsis !== null);
  check("ellipsis-tolerant quote does not include the ellipsis",
    trailingEllipsis ? !trailingEllipsis.quote.includes("...") : false,
    trailingEllipsis?.quote);

  const midEllipsis = locateEvidence(
    text,
    "A heading that is longer than the useful part ... 401 North Wabash Avenue, Chicago, Illinois 60611",
    "401 North Wabash Avenue, Chicago, Illinois 60611"
  );
  check("the segment containing the value wins over an unrelated longer segment",
    midEllipsis?.quote === "401 North Wabash Avenue, Chicago, Illinois 60611",
    midEllipsis?.quote);

  const summary = locateEvidence(
    text,
    "Tenant shall have no parking spaces under this Lease.",
    "There are no parking spaces"
  );
  check("summary values do not need to appear literally in the quote", summary !== null);

  const unrelatedSegment = locateEvidence(
    text,
    "8,450 rentable square feet ... something that is not in the document",
    "1 February 2026"
  );
  check("a segment that does not contain the value is rejected", unrelatedSegment === null);

  check("missing quote returns null", locateEvidence(text, "this text does not exist") === null);
  check("empty quote returns null", locateEvidence(text, "   ") === null);
  check("normalization is stable", normalizeForCompare("A\u00a0 b") === normalizeForCompare("a b"));

  if (failures > 0) {
    console.log(`\n${failures} check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log("\nEvidence checks passed.");
  }
}

main();
