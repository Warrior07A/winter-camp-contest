import { useEffect, useState } from "react";
import type { DocumentDetail as Detail, FieldValue } from "./api";
import { retryDocument } from "./api";
import { ReviewCard } from "./ReviewCard";
import { SourcePanel } from "./SourcePanel";
import {
  ProgressBar,
  ProgressLegend,
  Spinner,
  StatusChip,
  TypeGlyph,
  formatDate,
  relativeTime,
} from "./ui";

type Filter = "all" | "attention" | "gaps";

export function DocumentDetail({
  detail,
  loading,
  onRefresh,
  onUploadVersion,
  onSelectVersion,
  onError,
}: {
  detail: Detail;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onUploadVersion: () => void;
  onSelectVersion: (versionId?: string) => void;
  onError: (message: string) => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [activeValueId, setActiveValueId] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const { activeVersion, progress, document } = detail;
  const busy = activeVersion.status === "queued" || activeVersion.status === "extracting";
  const isCurrent = activeVersion.isCurrent;
  const attention = progress.pending;
  const changed = detail.values.filter((value) => value.evidenceChanged).length;
  const activeValue = detail.values.find((value) => value.id === activeValueId) ?? null;
  const activeEvidence = activeValue?.evidence ? { start: activeValue.evidence.start, end: activeValue.evidence.end } : null;

  useEffect(() => {
    setActiveValueId(null);
    setFilter("all");
  }, [activeVersion.id]);

  async function retry() {
    setRetrying(true);
    try {
      await retryDocument(document.id);
      await onRefresh();
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setRetrying(false);
    }
  }

  function locate(value: FieldValue) {
    if (!value.evidence) return;
    setActiveValueId(value.id);
  }

  const visibleValues = detail.values.filter((value) => {
    if (filter === "attention") return value.reviewStatus === "pending";
    if (filter === "gaps") return value.isGap;
    return true;
  });

  return (
    <section className={`detail ${loading ? "is-refreshing" : ""}`}>
      <header className="detail-head">
        <div className="detail-heading">
          <div className="breadcrumb">
            <TypeGlyph type={document.type} />
            <span>{document.typeLabel}</span>
            <span className="sep">/</span>
            <span className="mono">{document.id.slice(0, 8)}</span>
          </div>
          <div className="title-row">
            <h1>{document.title}</h1>
            <StatusChip status={activeVersion.status} />
          </div>
          <div className="meta-row">
            <span className="v-badge large">v{activeVersion.number}</span>
            {isCurrent ? <span className="muted">current</span> : <span className="muted">historical</span>}
            <span className="sep">·</span>
            <span className="muted">{activeVersion.filename}</span>
            <span className="sep">·</span>
            <span className="muted">updated {relativeTime(activeVersion.createdAt)}</span>
            {activeVersion.llmModel && (
              <>
                <span className="sep">·</span>
                <span className="mono muted">{activeVersion.llmModel}</span>
              </>
            )}
          </div>
        </div>
        <div className="detail-actions">
          <button type="button" className="button ghost small" onClick={() => void onRefresh()} disabled={loading}>
            {loading ? <Spinner size={12} /> : <span aria-hidden="true">↻</span>} Refresh
          </button>
          <button type="button" className="button secondary small" onClick={onUploadVersion}>
            Upload new version
          </button>
        </div>
      </header>

      {!isCurrent && (
        <div className="banner banner-history">
          <strong>Viewing version {activeVersion.number} of {detail.versions.length}.</strong> The current version is{" "}
          v{detail.versions.find((version) => version.id === document.currentVersionId)?.number ?? "?"}. Historical reviews are
          read-only, and the source text shown belongs to this version.
          <button type="button" className="banner-action" onClick={() => onSelectVersion(undefined)}>
            Go to current
          </button>
        </div>
      )}

      {activeVersion.status === "failed" && (
        <div className="banner banner-error">
          <div>
            <strong>Extraction failed.</strong>
            <p>{activeVersion.error ?? "The model could not complete this extraction."}</p>
            <span className="muted small">
              Nothing was written for this attempt beyond the job outcome. Retry is safe: values are written transactionally and
              deduplicated by field.
            </span>
          </div>
          <button type="button" className="button danger small" onClick={() => void retry()} disabled={retrying}>
            {retrying && <Spinner size={12} />}
            Retry extraction
          </button>
        </div>
      )}

      {busy && (
        <div className="banner banner-busy">
          <Spinner size={18} />
          <div>
            <strong>{activeVersion.status === "queued" ? "Queued for extraction." : "Extracting values…"}</strong>
            <p>
              {activeVersion.status === "queued"
                ? "The upload is already stored and acknowledged. A worker will parse the PDF and call the LLM next."
                : "Parsing text, asking the model for every field, then validating each quoted passage verbatim."}
            </p>
          </div>
          <span className="banner-eta">usually 5–20s</span>
        </div>
      )}

      <div className="progress-panel">
        <div className="progress-top">
          <div>
            <span className="kicker">Review progress</span>
            <div className="progress-numbers">
              <strong>{progress.reviewed}</strong>
              <span>of {progress.total} values reviewed</span>
            </div>
          </div>
          <div className={`attention-box ${attention === 0 ? "clear" : ""}`}>
            {attention > 0 ? (
              <>
                <strong>{attention}</strong> need{attention === 1 ? "s" : ""} your attention
                {changed > 0 && <span className="attention-sub">{changed} with changed evidence</span>}
                {progress.gaps > 0 && <span className="attention-sub">{progress.gaps} gap{progress.gaps === 1 ? "" : "s"}</span>}
              </>
            ) : progress.total > 0 ? (
              <>
                <strong>All caught up</strong>
                <span className="attention-sub">Every extracted value has a review</span>
              </>
            ) : (
              <>
                <strong>Awaiting extraction</strong>
                <span className="attention-sub">Values will appear here when ready</span>
              </>
            )}
          </div>
        </div>
        <ProgressBar progress={progress} />
        <ProgressLegend progress={progress} />
        {progress.gaps > 0 && (
          <p className="gap-summary">
            {progress.gaps} gap{progress.gaps === 1 ? "" : "s"} visible below — a missing value is never hidden or guessed.
          </p>
        )}
      </div>

      <nav className="version-tabs" aria-label="Document versions">
        {detail.versions
          .slice()
          .sort((a, b) => b.number - a.number)
          .map((version) => {
            const selected = version.id === activeVersion.id;
            return (
              <button
                key={version.id}
                type="button"
                className={`version-tab ${selected ? "selected" : ""}`}
                onClick={() => onSelectVersion(version.id === document.currentVersionId ? undefined : version.id)}
              >
                <span className="version-tab-title">
                  v{version.number}
                  {version.id === document.currentVersionId && <span className="current-tag">current</span>}
                </span>
                <span className="version-tab-meta">
                  {version.progress.total > 0
                    ? `${version.progress.reviewed}/${version.progress.total} reviewed`
                    : version.status === "failed"
                      ? "failed"
                      : version.status}
                </span>
              </button>
            );
          })}
        <div className="version-tabs-spacer" />
        <span className="version-timestamp muted small" title={formatDate(activeVersion.createdAt)}>
          v{activeVersion.number} uploaded {formatDate(activeVersion.createdAt)}
        </span>
      </nav>

      <div className="review-layout">
        <div className="values-column">
          <div className="values-head">
            <h2>
              Extracted values <span className="count">{detail.values.length}</span>
            </h2>
            <div className="filter-tabs" role="tablist" aria-label="Filter values">
              <button type="button" role="tab" aria-selected={filter === "all"} className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>
                All <span>{detail.values.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === "attention"}
                className={filter === "attention" ? "active" : ""}
                onClick={() => setFilter("attention")}
              >
                Needs review <span>{progress.pending}</span>
              </button>
              <button type="button" role="tab" aria-selected={filter === "gaps"} className={filter === "gaps" ? "active" : ""} onClick={() => setFilter("gaps")}>
                Gaps <span>{progress.gaps}</span>
              </button>
            </div>
          </div>

          {detail.values.length === 0 && (
            <div className="values-empty">
              <div className="values-empty-glyph">{busy ? <Spinner size={22} /> : "∅"}</div>
              <h3>{busy ? "Extraction in progress" : activeVersion.status === "failed" ? "No values were stored" : "No values for this version"}</h3>
              <p>
                {busy
                  ? "This page polls automatically. Values appear the moment the worker writes them."
                  : activeVersion.status === "failed"
                    ? "Retry the extraction above. A failed run never leaves partial values behind."
                    : "The expected fields will appear here after extraction."}
              </p>
            </div>
          )}

          {detail.values.length > 0 && visibleValues.length === 0 && (
            <div className="values-empty compact">
              <h3>Nothing in this filter</h3>
              <p>{filter === "attention" ? "Every value has been reviewed." : "This document has no gaps."}</p>
            </div>
          )}

          <div className="review-list">
            {visibleValues.map((value) => (
              <ReviewCard
                key={value.id}
                value={value}
                current={isCurrent && activeVersion.status === "extracted"}
                busy={loading}
                active={activeValueId === value.id}
                onReviewed={onRefresh}
                onLocate={locate}
                onError={onError}
              />
            ))}
          </div>
        </div>

        <SourcePanel
          text={detail.sourceText}
          versionNumber={activeVersion.number}
          status={activeVersion.status}
          active={activeEvidence}
        />
      </div>
    </section>
  );
}
