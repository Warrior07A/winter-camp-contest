import { useEffect, useRef } from "react";
import type { DocumentStatus } from "./api";

export function SourcePanel({
  text,
  versionNumber,
  status,
  active,
}: {
  text: string | null;
  versionNumber: number;
  status: DocumentStatus;
  active: { start: number; end: number } | null;
}) {
  const markRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (active && markRef.current) {
      markRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [active?.start, active?.end]);

  const start = active?.start ?? 0;
  const end = active?.end ?? 0;
  const hasHighlight = Boolean(active && text && start >= 0 && end > start && end <= text.length);

  return (
    <section className="source-panel" aria-label={`Source text for version ${versionNumber}`}>
      <div className="source-head">
        <div>
          <h3>Source document</h3>
          <p className="muted small">
            Version {versionNumber} · {text ? `${text.length.toLocaleString()} characters` : "text not parsed yet"}
          </p>
        </div>
        <span className="source-hint">{hasHighlight ? "Passage highlighted" : "Click a quote to locate it"}</span>
      </div>

      <div className={`source-scroll ${hasHighlight ? "has-highlight" : ""}`}>
        {text ? (
          <pre className="source-text">
            {hasHighlight ? (
              <>
                {text.slice(0, start)}
                <mark ref={markRef} className="evidence-mark">
                  {text.slice(start, end)}
                </mark>
                {text.slice(end)}
              </>
            ) : (
              text
            )}
          </pre>
        ) : (
          <div className="source-empty">
            <div className="source-empty-glyph">PDF</div>
            <p>
              {status === "failed"
                ? "The PDF could not be parsed. Retry the extraction to try again."
                : status === "queued"
                  ? "This version is queued. Its text will appear as soon as a worker parses the PDF."
                  : "Parsing the PDF… the text will appear here in a moment."}
            </p>
          </div>
        )}
      </div>
      <div className="source-foot">
        <span className="muted small">Quotes are validated verbatim against this text before they are stored.</span>
      </div>
    </section>
  );
}
