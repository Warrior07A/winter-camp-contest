import type { DocumentSummary } from "./api";
import { ProgressBar, StatusChip, TypeGlyph, relativeTime } from "./ui";

export function DocumentList({
  documents,
  selectedId,
  onSelect,
}: {
  documents: DocumentSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const totalPending = documents.reduce((sum, doc) => sum + doc.progress.pending, 0);

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <div>
          <h2>Documents</h2>
          <p className="muted small">
            {documents.length} document{documents.length === 1 ? "" : "s"}
            {totalPending > 0 ? ` · ${totalPending} to review` : " · all caught up"}
          </p>
        </div>
        <span className="sidebar-count">{documents.length}</span>
      </div>

      <div className="doc-list">
        {documents.length === 0 && <div className="list-empty">No documents yet. Upload a PDF to begin.</div>}
        {documents.map((doc) => {
          const selected = doc.id === selectedId;
          const busy = doc.status === "queued" || doc.status === "extracting";
          return (
            <button
              key={doc.id}
              type="button"
              className={`doc-item ${selected ? "selected" : ""} ${doc.status === "failed" ? "is-failed" : ""}`}
              onClick={() => onSelect(doc.id)}
              aria-current={selected ? "page" : undefined}
            >
              <div className="doc-item-top">
                <TypeGlyph type={doc.type} />
                <div className="doc-item-heading">
                  <div className="doc-item-title" title={doc.title}>
                    {doc.title}
                  </div>
                  <div className="doc-item-meta">
                    <span>{doc.typeLabel}</span>
                    {doc.currentVersion && <span className="v-badge">v{doc.currentVersion.number}</span>}
                    <span>·</span>
                    <span>{relativeTime(doc.updatedAt)}</span>
                  </div>
                </div>
                <StatusChip status={doc.status} />
              </div>

              <div className="doc-item-progress">
                <ProgressBar progress={doc.progress} compact />
                <div className="doc-item-progress-row">
                  {busy ? (
                    <span className="muted small">
                      {doc.status === "queued" ? "Waiting for a worker…" : "Reading the document…"}
                    </span>
                  ) : doc.status === "failed" ? (
                    <span className="danger small">Extraction failed — open to retry</span>
                  ) : (
                    <span className="muted small">
                      {doc.progress.reviewed} of {doc.progress.total} reviewed
                    </span>
                  )}
                  {doc.progress.pending > 0 && (
                    <span className="attention-pill">
                      {doc.progress.pending} need{doc.progress.pending === 1 ? "s" : ""} review
                    </span>
                  )}
                  {doc.progress.pending === 0 && doc.progress.total > 0 && (
                    <span className="done-pill">Reviewed</span>
                  )}
                </div>
              </div>
            </button>
          );
        })}
      </div>

      <div className="sidebar-foot">
        <span className="live-dot" aria-hidden="true" />
        Live status while extraction runs
        <span className="muted">· refreshes every 2.5s</span>
      </div>
    </aside>
  );
}
