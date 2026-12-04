import { useState } from "react";
import type { FieldValue } from "./api";
import { resetReview, reviewField } from "./api";
import { Spinner, StatusChip, relativeTime } from "./ui";

export function ReviewCard({
  value,
  current,
  busy,
  active,
  onReviewed,
  onLocate,
  onError,
}: {
  value: FieldValue;
  current: boolean;
  busy: boolean;
  active: boolean;
  onReviewed: () => Promise<void> | void;
  onLocate: (value: FieldValue) => void;
  onError: (message: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState(value.review?.note ?? "");
  const [saving, setSaving] = useState(false);

  const reviewed = value.reviewStatus !== "pending";
  const hasCorrection = value.review?.action === "corrected";
  const effective = value.effectiveValue;

  async function save(input: { action: "approve" | "correct"; value?: string; note?: string }) {
    setSaving(true);
    try {
      await reviewField(value.id, { ...input, reviewer: "Akshat" });
      setEditing(false);
      await onReviewed();
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function undo() {
    if (!window.confirm("Reset this review back to pending?")) return;
    setSaving(true);
    try {
      await resetReview(value.id);
      await onReviewed();
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function beginCorrection() {
    setDraft(hasCorrection ? value.review?.correctedValue ?? "" : effective ?? "");
    setNote(value.review?.note ?? "");
    setEditing(true);
  }

  const className = [
    "review-card",
    `status-${value.reviewStatus}`,
    value.isGap ? "is-gap" : "",
    value.carriedOver ? "is-carried" : "",
    value.evidenceChanged ? "is-changed" : "",
    active ? "is-active" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article className={className} id={`value-${value.id}`}>
      <header className="review-head">
        <button
          type="button"
          className="field-title"
          onClick={() => onLocate(value)}
          disabled={!value.evidence}
          title={value.evidence ? "Locate evidence in the source" : undefined}
        >
          <span className="field-label">{value.fieldLabel}</span>
          <code className="field-key">{value.fieldKey}</code>
        </button>
        <div className="review-chips">
          {value.carriedOver ? <StatusChip status="carried" /> : <StatusChip status={value.reviewStatus} />}
          {value.isGap && <span className="chip chip-gap">Gap</span>}
          {value.evidenceChanged && !value.carriedOver && <span className="chip chip-changed">Evidence changed</span>}
        </div>
      </header>

      <div className="review-body">
        <div className="value-block">
          {value.isGap && !hasCorrection ? (
            <div className="gap-box">
              <div className="gap-title">No value found</div>
              <p>{value.gapReason ?? "The model could not support a value with a quote."}</p>
            </div>
          ) : (
            <>
              <div className={`value-text ${hasCorrection ? "is-corrected" : ""}`}>{effective || "—"}</div>
              {hasCorrection && (
                <div className="extracted-line">
                  Extracted value: <s>{value.extractedValue ?? "no value"}</s>
                </div>
              )}
              {value.isGap && hasCorrection && <div className="extracted-line">Manually supplied — the source has no value for this field.</div>}
            </>
          )}

          {value.review?.note && (
            <div className="review-note">
              <span className="note-mark">Note</span> “{value.review.note}”
            </div>
          )}

          {reviewed && value.review && (
            <div className="review-meta">
              {value.review.action === "corrected" ? "Corrected" : "Approved"} by {value.review.reviewer}
              <span>·</span>
              {relativeTime(value.review.createdAt)}
            </div>
          )}
        </div>

        {current && (
          <div className="value-actions">
            {!editing && (
              <>
                <button
                  type="button"
                  className={`button small ${value.reviewStatus === "approved" ? "subtle" : "approve"}`}
                  onClick={() => void save({ action: "approve" })}
                  disabled={saving || busy}
                >
                  {saving && <Spinner size={12} />}
                  {value.isGap ? "Acknowledge gap" : "Approve"}
                </button>
                <button type="button" className="button small secondary" onClick={beginCorrection} disabled={saving || busy}>
                  {value.isGap ? "Provide value" : "Correct"}
                </button>
                {reviewed && (
                  <button type="button" className="link-button" onClick={() => void undo()} disabled={saving || busy}>
                    Reset
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {!current && <div className="read-only">Read-only historical version</div>}
      </div>

      {value.evidence && (
        <button type="button" className="evidence" onClick={() => onLocate(value)}>
          <span className="evidence-label">Evidence</span>
          <q className="evidence-quote">{value.evidence.quote}</q>
          <span className="evidence-action">Locate in source ↗</span>
        </button>
      )}

      {value.previous && (value.evidenceChanged || value.carriedOver || value.previous.review) && (
        <div className={`previous-box ${value.carriedOver ? "carried" : "changed"}`}>
          <div className="previous-head">
            <span>
              {value.carriedOver
                ? `Carried over from v${value.previous.versionNumber}`
                : value.evidenceChanged
                  ? `Changed from v${value.previous.versionNumber}`
                  : `Previously reviewed in v${value.previous.versionNumber}`}
            </span>
            {value.previous.review && (
              <span className="previous-badge">
                {value.previous.review.action === "corrected" ? "Corrected" : "Approved"}
                {value.previous.review.carriedOver ? " (carried)" : ""}
              </span>
            )}
          </div>
          <div className="previous-body">
            <span className="previous-value">
              {value.previous.isGap && !value.previous.review?.correctedValue
                ? "No value"
                : value.previous.effectiveValue ?? "No value"}
            </span>
            {value.previous.review?.note && <span className="previous-note">“{value.previous.review.note}”</span>}
            {value.carriedOver && value.review && (
              <span className="previous-note">
                Review {value.review.action === "corrected" ? "correction" : "approval"} kept on this version.
              </span>
            )}
          </div>
        </div>
      )}

      {editing && (
        <form
          className="correction-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!draft.trim()) return;
            void save({ action: "correct", value: draft.trim(), note: note.trim() || undefined });
          }}
        >
          <div className="correction-grid">
            <label className="field">
              <span className="field-label">{value.isGap ? "Value" : "Corrected value"}</span>
              <input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={value.isGap ? "Enter the value from the document" : "Corrected value"}
                autoFocus
                maxLength={2000}
              />
            </label>
            <label className="field">
              <span className="field-label">
                Note <span className="optional">optional</span>
              </span>
              <input
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="Why is this correction needed?"
                maxLength={2000}
              />
            </label>
          </div>
          <div className="correction-actions">
            <button type="button" className="button ghost small" onClick={() => setEditing(false)} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="button primary small" disabled={!draft.trim() || saving}>
              {saving && <Spinner size={12} />}
              Save correction
            </button>
          </div>
        </form>
      )}
    </article>
  );
}
