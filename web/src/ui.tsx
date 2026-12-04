import type { Progress } from "./api";

export function StatusChip({ status, label }: { status: string; label?: string }) {
  const text =
    label ??
    ({
      queued: "Queued",
      extracting: "Extracting",
      extracted: "Extracted",
      failed: "Failed",
      pending: "Pending",
      approved: "Approved",
      corrected: "Corrected",
      carried: "Carried over",
    }[status] ?? status);
  return (
    <span className={`chip chip-${status}`}>
      <span className="chip-dot" aria-hidden="true" />
      {text}
    </span>
  );
}

export function ProgressBar({ progress, compact = false }: { progress: Progress; compact?: boolean }) {
  const total = progress.total;
  const pct = (n: number) => (total > 0 ? `${(n / total) * 100}%` : "0%");
  return (
    <div className={`progress-track ${compact ? "compact" : ""}`} role="img" aria-label={`${progress.reviewed} of ${total} values reviewed`}>
      {total === 0 ? (
        <span className="progress-empty" />
      ) : (
        <>
          <span className="seg seg-approved" style={{ width: pct(progress.approved) }} title={`${progress.approved} approved`} />
          <span className="seg seg-corrected" style={{ width: pct(progress.corrected) }} title={`${progress.corrected} corrected`} />
          <span className="seg seg-carried" style={{ width: pct(progress.carriedOver) }} title={`${progress.carriedOver} carried over`} />
          <span className="seg seg-pending" style={{ width: pct(progress.pending) }} title={`${progress.pending} pending`} />
        </>
      )}
    </div>
  );
}

export function ProgressLegend({ progress }: { progress: Progress }) {
  return (
    <div className="legend">
      <span><i className="dot dot-approved" /> Approved <b>{progress.approved}</b></span>
      <span><i className="dot dot-corrected" /> Corrected <b>{progress.corrected}</b></span>
      <span><i className="dot dot-carried" /> Carried over <b>{progress.carriedOver}</b></span>
      <span><i className="dot dot-pending" /> Pending <b>{progress.pending}</b></span>
    </div>
  );
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  if (seconds < 604_800) return `${Math.round(seconds / 86_400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

export function TypeGlyph({ type }: { type: string }) {
  const glyph = type === "invoice" ? "INV" : type === "lease" ? "LSE" : type === "market_report" ? "RPT" : "DOC";
  return <span className={`type-glyph glyph-${type}`}>{glyph}</span>;
}
