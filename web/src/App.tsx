import { useCallback, useEffect, useRef, useState } from "react";
import type { DocumentDetail as Detail, DocumentSummary, DocumentType } from "./api";
import { getDocument, getDocumentTypes, getDocuments } from "./api";
import { DocumentDetail } from "./DocumentDetail";
import { DocumentList } from "./DocumentList";
import { UploadDialog } from "./UploadDialog";
import { Spinner, TypeGlyph } from "./ui";

type UploadState = { mode: "new" } | { mode: "version"; document: DocumentSummary } | null;
type Toast = { kind: "success" | "error"; message: string } | null;

function parseHash(): { documentId: string | null; versionId: string | null } {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [path, query = ""] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  const documentId = parts[0] === "documents" && parts[1] ? decodeURIComponent(parts[1]) : null;
  const versionId = new URLSearchParams(query).get("version");
  return { documentId, versionId };
}

function navigateTo(documentId: string, versionId?: string | null) {
  const next = `#/documents/${documentId}${versionId ? `?version=${encodeURIComponent(versionId)}` : ""}`;
  if (window.location.hash === next) return false;
  window.location.hash = next;
  return true;
}

export default function App() {
  const initial = parseHash();
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initial.documentId);
  const [versionId, setVersionId] = useState<string | null>(initial.versionId);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [types, setTypes] = useState<DocumentType[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [upload, setUpload] = useState<UploadState>(null);
  const [toast, setToast] = useState<Toast>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const autoSelected = useRef(false);

  const showError = useCallback((message: string) => setToast({ kind: "error", message }), []);
  const showSuccess = useCallback((message: string) => setToast({ kind: "success", message }), []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Hash is the router: reloads and back/forward keep the same document open.
  useEffect(() => {
    const sync = () => {
      const next = parseHash();
      setSelectedId(next.documentId);
      setVersionId(next.versionId);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const refreshDocuments = useCallback(async () => {
    const next = await getDocuments();
    setDocuments(next);
    return next;
  }, []);

  const refreshDetail = useCallback(async () => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const next = await getDocument(selectedId, versionId);
    setDetail(next);
  }, [selectedId, versionId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [docs, typeList] = await Promise.all([getDocuments(), getDocumentTypes()]);
        if (cancelled) return;
        setDocuments(docs);
        setTypes(typeList);
        setFatalError(null);
      } catch (error) {
        if (!cancelled) setFatalError((error as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (autoSelected.current || selectedId || documents.length === 0) return;
    autoSelected.current = true;
    navigateTo(documents[0]!.id);
  }, [documents, selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const next = await getDocument(selectedId, versionId);
        if (!cancelled) {
          setDetail(next);
          setFatalError(null);
        }
      } catch (error) {
        if (!cancelled) {
          setDetail(null);
          setFatalError((error as Error).message);
          if (versionId) navigateTo(selectedId, null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, versionId]);

  const listBusy = documents.some((doc) => doc.status === "queued" || doc.status === "extracting");
  const detailBusy =
    detail?.activeVersion.status === "queued" || detail?.activeVersion.status === "extracting";
  const busy = Boolean(listBusy || detailBusy);

  // Poll only while something is moving. Once everything is terminal the UI is
  // quiet; the Refresh button covers out-of-band changes.
  useEffect(() => {
    if (!busy) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const docs = await getDocuments();
        if (cancelled) return;
        setDocuments(docs);
        if (selectedId) {
          const next = await getDocument(selectedId, versionId);
          if (!cancelled) setDetail(next);
        }
      } catch {
        // transient errors while the API restarts are ignored; next tick retries
      }
    };
    const interval = window.setInterval(() => void tick(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [busy, selectedId, versionId]);

  async function manualRefresh() {
    setRefreshing(true);
    try {
      await Promise.all([refreshDocuments(), refreshDetail()]);
    } catch (error) {
      showError((error as Error).message);
    } finally {
      setRefreshing(false);
    }
  }

  function selectDocument(id: string) {
    if (id === selectedId) {
      void manualRefresh();
      return;
    }
    navigateTo(id);
  }

  function selectVersion(nextVersionId?: string) {
    if (!selectedId) return;
    if (navigateTo(selectedId, nextVersionId ?? null)) return;
    void manualRefresh();
  }

  async function onUploadDone(documentId: string, _versionId: string) {
    setUpload(null);
    showSuccess("Upload stored. Extraction is queued — the page updates automatically.");
    autoSelected.current = true;
    const changed = navigateTo(documentId, null);
    if (!changed) {
      await manualRefresh();
    } else {
      await refreshDocuments().catch(() => undefined);
    }
  }

  const pendingTotal = documents.reduce((sum, doc) => sum + doc.progress.pending, 0);
  const failedTotal = documents.filter((doc) => doc.status === "failed").length;
  const currentSummary = detail ? documents.find((doc) => doc.id === detail.document.id) ?? null : null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#/" onClick={() => setSelectedId(null)}>
          <span className="brand-mark" aria-hidden="true">P</span>
          <span className="brand-copy">
            <span className="brand-name">Provenance</span>
            <span className="brand-tagline">Evidence-backed document review</span>
          </span>
        </a>

        <div className="topbar-right">
          <div className="attention-summary" aria-live="polite">
            {pendingTotal > 0 ? (
              <>
                <span className="pulse-dot" aria-hidden="true" />
                <strong>{pendingTotal}</strong> value{pendingTotal === 1 ? "" : "s"} need review
              </>
            ) : (
              <>
                <span className="calm-dot" aria-hidden="true" />
                All caught up
              </>
            )}
            {failedTotal > 0 && <span className="failed-summary">{failedTotal} failed</span>}
          </div>
          <button type="button" className="button primary" onClick={() => setUpload({ mode: "new" })}>
            <span aria-hidden="true">+</span> Upload PDF
          </button>
        </div>
      </header>

      <div className="workspace">
        <DocumentList documents={documents} selectedId={selectedId} onSelect={selectDocument} />

        <main className="main-panel">
          {fatalError && (
            <div className="banner banner-error standalone">
              <div>
                <strong>Could not load the workspace.</strong>
                <p>{fatalError}</p>
                <span className="muted small">
                  Check that the API is running on port 4000 and that DATABASE_URL / REDIS_URL are correct.
                </span>
              </div>
              <button type="button" className="button small secondary" onClick={() => void manualRefresh()}>
                Try again
              </button>
            </div>
          )}

          {!selectedId && !fatalError && (
            <section className="welcome">
              <p className="eyebrow">Document intelligence, with receipts</p>
              <h1>
                Read the source.
                <br />
                Not just the answer.
              </h1>
              <p className="welcome-lede">
                Every extracted value is tied to the exact passage it came from. Approve it, correct it, and when a new version
                arrives, your reviewed work follows the evidence that did not change.
              </p>
              <div className="welcome-actions">
                <button type="button" className="button primary" onClick={() => setUpload({ mode: "new" })}>
                  Upload a PDF
                </button>
                {documents[0] && (
                  <button type="button" className="button secondary" onClick={() => navigateTo(documents[0]!.id)}>
                    Open {documents[0]!.title}
                  </button>
                )}
              </div>

              <div className="how-grid">
                <div className="how-card">
                  <span className="how-index">01</span>
                  <h3>Ingest in the background</h3>
                  <p>Uploads are acknowledged immediately. Redis coordinates parsing and LLM work; Postgres keeps the truth.</p>
                </div>
                <div className="how-card">
                  <span className="how-index">02</span>
                  <h3>Validate every quote</h3>
                  <p>A value survives only if its evidence appears verbatim in that version's text. Otherwise it becomes a visible gap.</p>
                </div>
                <div className="how-card">
                  <span className="how-index">03</span>
                  <h3>Keep reviews on revision</h3>
                  <p>Unchanged evidence carries its approval or correction forward. Changed evidence comes back with context.</p>
                </div>
              </div>

              <div className="welcome-docs">
                <span className="muted small">In the workspace now</span>
                <div className="welcome-doc-row">
                  {documents.map((doc) => (
                    <button key={doc.id} type="button" className="welcome-doc" onClick={() => navigateTo(doc.id)}>
                      <TypeGlyph type={doc.type} />
                      <span>{doc.title}</span>
                      <span className="muted small">{doc.progress.pending} to review</span>
                    </button>
                  ))}
                  {documents.length === 0 && <span className="muted">No documents yet.</span>}
                </div>
              </div>
            </section>
          )}

          {selectedId && !detail && loading && (
            <div className="detail-skeleton">
              <div className="skeleton-line short" />
              <div className="skeleton-line title" />
              <div className="skeleton-card" />
              <div className="skeleton-card" />
              <div className="skeleton-card" />
            </div>
          )}

          {detail && (
            <DocumentDetail
              detail={detail}
              loading={refreshing}
              onRefresh={manualRefresh}
              onUploadVersion={() => {
                if (currentSummary) setUpload({ mode: "version", document: currentSummary });
              }}
              onSelectVersion={selectVersion}
              onError={showError}
            />
          )}
        </main>
      </div>

      {upload && (
        <UploadDialog
          mode={upload.mode}
          document={upload.mode === "version" ? upload.document : null}
          types={types}
          onClose={() => setUpload(null)}
          onDone={onUploadDone}
        />
      )}

      {toast && (
        <div className={`toast ${toast.kind}`} role="status">
          <span className="toast-icon" aria-hidden="true">{toast.kind === "success" ? "✓" : "!"}</span>
          <span>{toast.message}</span>
          <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => setToast(null)}>
            ×
          </button>
        </div>
      )}

      {refreshing && detail && (
        <div className="refresh-indicator">
          <Spinner size={12} /> refreshing
        </div>
      )}
    </div>
  );
}
