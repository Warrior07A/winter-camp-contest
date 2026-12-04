import { useEffect, useRef, useState } from "react";
import type { DocumentSummary, DocumentType } from "./api";
import { createDocument, uploadVersion } from "./api";
import { Spinner } from "./ui";

type Props = {
  mode: "new" | "version";
  document?: DocumentSummary | null;
  types: DocumentType[];
  onClose: () => void;
  onDone: (documentId: string, versionId: string) => void;
};

export function UploadDialog({ mode, document, types, onClose, onDone }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [type, setType] = useState(types[0]?.type ?? "invoice");
  const [title, setTitle] = useState("");
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, submitting]);

  useEffect(() => {
    if (mode === "version" && document) {
      setTitle("");
    }
  }, [mode, document]);

  function pickFile(next: File | null) {
    setError(null);
    if (!next) {
      setFile(null);
      return;
    }
    if (!/\.pdf$/i.test(next.name) && next.type !== "application/pdf") {
      setError("Choose a PDF file.");
      return;
    }
    if (next.size > 25 * 1024 * 1024) {
      setError("The PDF is larger than the 25 MB limit.");
      return;
    }
    setFile(next);
  }

  async function submit() {
    if (!file || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      if (mode === "new") {
        form.append("type", type);
        if (title.trim()) form.append("title", title.trim());
        const result = await createDocument(form);
        onDone(result.documentId, (result as { versionId?: string }).versionId ?? "");
      } else if (document) {
        const result = await uploadVersion(document.id, form);
        onDone(document.id, result.versionId);
      }
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  const selectedType = types.find((entry) => entry.type === type);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && !submitting && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="upload-title">
        <div className="modal-head">
          <div>
            <p className="eyebrow">{mode === "new" ? "New document" : `New version · v${(document?.currentVersion?.number ?? 0) + 1}`}</p>
            <h2 id="upload-title">{mode === "new" ? "Ingest a PDF" : "Upload a revised PDF"}</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close" disabled={submitting}>
            ×
          </button>
        </div>

        <div className="modal-body">
          {mode === "new" ? (
            <label className="field">
              <span className="field-label">Document type</span>
              <select value={type} onChange={(event) => setType(event.target.value)} disabled={submitting}>
                {types.map((entry) => (
                  <option key={entry.type} value={entry.type}>
                    {entry.label}
                  </option>
                ))}
              </select>
              {selectedType && (
                <span className="field-hint">
                  Extracts {selectedType.fields.length} fields: {selectedType.fields.slice(0, 4).map((f) => f.label.toLowerCase()).join(", ")}
                  {selectedType.fields.length > 4 ? "…" : ""}
                </span>
              )}
            </label>
          ) : (
            <div className="version-context">
              <div className="version-context-title">{document?.title}</div>
              <p>
                v{(document?.currentVersion?.number ?? 0) + 1} will be parsed and extracted in the background. Reviews whose evidence is
                unchanged will carry over automatically; changed values return to pending.
              </p>
            </div>
          )}

          {mode === "new" && (
            <label className="field">
              <span className="field-label">
                Title <span className="optional">optional</span>
              </span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="e.g. Invoice INV-2041 — Northwind Cloud"
                maxLength={200}
                disabled={submitting}
              />
              <span className="field-hint">Defaults to the document type and filename.</span>
            </label>
          )}

          <div
            className={`dropzone ${dragging ? "dragging" : ""} ${file ? "has-file" : ""}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              pickFile(event.dataTransfer.files[0] ?? null);
            }}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") inputRef.current?.click();
            }}
          >
            <input
              ref={inputRef}
              type="file"
              accept="application/pdf,.pdf"
              hidden
              onChange={(event) => pickFile(event.target.files?.[0] ?? null)}
            />
            {file ? (
              <>
                <span className="file-badge">PDF</span>
                <div>
                  <div className="file-name">{file.name}</div>
                  <div className="muted small">{(file.size / 1024).toFixed(0)} KB · click to replace</div>
                </div>
              </>
            ) : (
              <>
                <span className="upload-glyph" aria-hidden="true">↑</span>
                <div>
                  <div className="drop-title">Drop a PDF here, or click to choose one</div>
                  <div className="muted small">Text-based PDF up to 25 MB. Scanned images need OCR and will fail visibly.</div>
                </div>
              </>
            )}
          </div>

          {error && <div className="inline-error" role="alert">{error}</div>}

          <div className="modal-note">
            <strong>Upload returns immediately.</strong> The PDF is stored and queued; a Redis worker does the parsing and LLM extraction.
          </div>
        </div>

        <div className="modal-actions">
          <button type="button" className="button ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button type="button" className="button primary" onClick={submit} disabled={!file || submitting}>
            {submitting && <Spinner />}
            {mode === "new" ? "Upload & extract" : "Upload new version"}
          </button>
        </div>
      </div>
    </div>
  );
}
