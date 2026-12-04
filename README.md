# Provenance

Evidence-backed document extraction with human review that survives new document versions.

Upload a PDF, get every expected field back with a **verbatim quote** that proves it, review each value, then upload a revision. Reviews whose supporting evidence did not change are carried forward automatically; values whose evidence changed come back to the reviewer with the previous value and review visible beside them. Missing information is always shown as a gap — never guessed.

---

## 1. Quick start

### Prerequisites

| Dependency | Notes |
| --- | --- |
| Node.js | 20+ (developed and tested on 26) |
| npm | 10+ (workspaces) |
| PostgreSQL | Any 14+ instance. A Neon connection string works out of the box. |
| Redis | 7.x, reachable over TCP. Used **only** for the BullMQ queue. |
| Groq API key | Any key with access to `openai/gpt-oss-120b`. |

### Configure

```bash
cp api/.env.example api/.env
```

Edit `api/.env` and set at minimum:

```dotenv
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
REDIS_URL=redis://127.0.0.1:6379
GROQ_API_KEY=gsk_...
```

Everything else has a sane default (see [Configuration](#13-configuration)).

### Install and run

```bash
npm install

# Development: API on :4000, Vite UI on :5173 (proxying /api to :4000)
npm run dev

# ...or production: build both workspaces, then let the API serve web/dist
npm run build
npm start
```

With `AUTO_SEED=true` (the default) the first boot seeds three fixture documents at version 1 and extracts them in the background. The UI opens on **http://localhost:5173** in dev, or **http://localhost:4000** when serving the built UI.

The API is ready when:

```bash
curl -s localhost:4000/api/health
# {"ok":true,"database":"up","redis":"up","queue":{...},"model":"openai/gpt-oss-120b",...}
```

### Seed manually (optional)

```bash
npm run seed
```

Seeding is idempotent. It seeds **only version 1** of each fixture. To test carry-over, upload `fixtures/documents/invoice-001.v2.pdf` as a new version of the invoice.

### Recreate the fixture PDFs (optional)

The PDFs are checked in. If you need to rebuild them:

```bash
npm run fixtures     # writes fixtures/documents/*.pdf via PDFKit
```

---

## 2. The 90-second tour

1. Open the UI. The left rail lists three documents with status, version, progress and a "needs review" count. The sidebar and top bar tell you the total attention required within a glance.
2. Open **Invoice INV-2041**. Nine values are listed beside a scrollable panel of the version's parsed source text. Click any quote (or the field name) to jump to and highlight it in the source.
3. Approve a couple of values; correct `vendor_name` and `total_amount` with a note.
4. Click **Upload new version** and choose `fixtures/documents/invoice-001.v2.pdf`.
5. The new version is parsed and extracted in the background. When it lands:
   - `invoice_number`, `currency` and `vendor_name` are **carried over** (their evidence did not change) and keep their reviews.
   - `po_number` and `total_amount` are **back to pending**, flagged **Evidence changed**, and show the previous value and review inline.
   - The version tabs let you open v1 read-only; v1's reviews and source text are still there.
6. Open the lease. `parking_spaces` is a visible **gap**: the document never mentions parking, so no value was invented.

---

## 3. Architecture

```
                 ┌─────────────────────────────────────────────┐
   PDF upload ──▶│  Express API (api/src)                      │
                 │  • validates magic bytes, stores the file    │
                 │  • writes document + version + run to PG    │
                 │  • enqueues BullMQ job (bounded, non-fatal) │──▶ Redis
                 │  • returns immediately                      │      (coordination only)
                 └──────────────────────┬──────────────────────┘
                                        │
                    ┌───────────────────▼────────────────────┐
                    │  Worker (same process)                 │
                    │  parse PDF → LLM extract → validate    │
                    │  evidence → upsert values → commit     │
                    └───────────────────┬────────────────────┘
                                        │
                    ┌───────────────────▼────────────────────┐
                    │  PostgreSQL (schema: provenance)       │
                    │  documents, document_versions,         │
                    │  values, reviews, extraction_runs      │
                    │  = the system of record                │
                    └────────────────────────────────────────┘

   Reconciler (every 10s, same process): compares PG with Redis and repairs
   missing jobs, dead heartbeats, and status drift. Redis can be flushed at
   any time without losing documents or reviews.
```

**Why a single process?** The API, worker and reconciler share one Node process to keep the assignment self-contained. They only communicate through Postgres and Redis, so splitting the worker into its own process is a deployment change, not a code change — with one caveat about boot recovery noted in [Open decisions](#15-open-decisions).

---

## 4. Data model

All application tables live in the `provenance` schema so the database can be shared. `api/src/db/schema.ts` is the single source of truth; migrations are additive and idempotent, guarded by an advisory lock (`918273645`).

### `documents`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid PK | |
| `source_key` | text unique | Used only by the seeder for idempotency. |
| `type` | text | `invoice` \| `lease` \| `market_report`. Validated against `fixtures/expected-fields.json`. |
| `title` | text | |
| `current_version_id` | uuid FK → `document_versions` | `ON DELETE SET NULL`. |
| `status` | text | `queued` \| `extracting` \| `extracted` \| `failed`. Mirrors the current version. |
| `last_error` | text | Mirrors the current version's error. |
| `created_at`, `updated_at` | timestamptz | |

### `document_versions`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid PK | |
| `document_id` | uuid FK | `ON DELETE CASCADE`. |
| `version_number` | integer | Unique per document. |
| `filename`, `storage_path`, `sha256`, `file_size` | | The PDF is stored on disk under `api/storage/`. |
| `parsed_text` | text | Cached extracted text; also the oracle for evidence validation. |
| `status`, `error` | | Same state machine as documents, per version. |
| `heartbeat_at` | timestamptz | Worker liveness. Updated every 7s while processing. |
| `extraction_started_at`, `extraction_finished_at` | timestamptz | |
| `llm_model`, `llm_prompt`, `llm_response` | | Audit copy of the successful extraction. |
| unique | `(document_id, version_number)` | |

### `values`

One row per **expected field per version**. The extracted value is immutable; reviews are stored separately.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid PK | |
| `document_id`, `version_id` | uuid FK | Cascade. |
| `field_key`, `field_label`, `display_order` | | Driven by the type config. |
| `extracted_value` | text | `NULL` for gaps. Never overwritten by a correction. |
| `is_gap`, `gap_code`, `gap_reason` | | See [gaps](#7-evidence-validation-and-gaps). |
| `evidence_quote` | text | **Guaranteed to be a literal substring** of `document_versions.parsed_text`. |
| `evidence_start`, `evidence_end` | integer | Offsets into that version's text. |
| `evidence_hash` | text | SHA-256 of the normalized quote. Used for carry-over. |
| `review_status` | text | `pending` \| `approved` \| `corrected`. |
| `carried_over` | boolean | True when a prior review was copied onto this value. |
| `evidence_changed` | boolean | True when a predecessor existed and its support no longer holds. |
| `carried_from_value_id` | uuid FK → `values` | Provenance pointer to the value the review came from. |
| `previous_value_id` | uuid FK → `values` | Pointers to the immediately preceding version's value. |
| unique | `(version_id, field_key)` | Makes extraction idempotent. |

### `reviews`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid PK | |
| `value_id` | uuid FK **unique** | One review per value. |
| `action` | text | `approved` \| `corrected`. |
| `original_value` | text | Snapshot of what was extracted. |
| `corrected_value` | text | Present only for corrections. |
| `note` | text | Free text, shown beside the value. |
| `reviewer` | text | Defaults to `reviewer`. |
| `carried_over` | boolean | This review was copied from an earlier version. |
| `carried_from_review_id` | uuid FK → `reviews` | Audit chain across versions. |

### `extraction_runs`

Every attempt, including failed and superseded ones — the audit trail for "show me the prompt and the raw response".

| Column | Notes |
| --- | --- |
| `id`, `version_id`, `attempt` | `unique (version_id, attempt)`. |
| `status` | `queued` \| `running` \| `succeeded` \| `failed` \| `skipped`. |
| `job_id` | BullMQ job id (`run-<runId>`). |
| `error` | Human-readable failure. |
| `llm_model`, `prompt`, `raw_response` | Stored per attempt. |
| `started_at`, `finished_at` | |
| partial unique index | At most one `queued`/`running` run per version. |

---

## 5. API

Base path `/api`. JSON everywhere except uploads (`multipart/form-data`).

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | DB/Redis/queue health + configured model. |
| `GET` | `/document-types` | Types and their expected fields. |
| `GET` | `/documents` | List with status, current version and progress. |
| `POST` | `/documents` | Upload a new document (returns **immediately**). |
| `GET` | `/documents/:id` | Detail for the current or `?version=<id>` version. |
| `GET` | `/documents/:id/progress` | Mutually-exclusive review buckets. |
| `GET` | `/documents/:id/runs` | Extraction attempts with prompt + raw response. |
| `POST` | `/documents/:id/versions` | Upload a new version (202 Accepted). |
| `POST` | `/documents/:id/retry` | Retry a failed/queued version (`{versionId?}`). |
| `POST` | `/values/:id/review` | `{action: "approve" \| "correct", value?, note?, reviewer?}`. |
| `DELETE` | `/values/:id/review` | Reset a value to pending. |

### `POST /documents`

`multipart/form-data`: `file` (PDF, ≤25 MB), `type`, optional `title`.

```json
HTTP 201
{ "documentId": "…", "versionId": "…", "versionNumber": 1, "status": "queued" }
```

The request commits the document, version and run to Postgres, applies a **bounded** (1.5s) enqueue, and returns. It never waits for parsing or the LLM. If Redis is unreachable, the reconciler enqueues the run within 10s.

### `GET /documents/:id`

Returns `document`, `versions[]`, `activeVersion`, `expectedFields[]`, `values[]`, `progress`, and `sourceText`. Each value carries `extractedValue`, `effectiveValue` (the correction if any), `evidence`, `reviewStatus`, `carriedOver`, `evidenceChanged`, `review`, and `previous` (the predecessor's value + review). Pass `?version=<versionId>` to view history; source text is always that version's own text.

### `GET /documents/:id/progress`

```json
{ "pending": 6, "approved": 2, "corrected": 0, "carriedOver": 3,
  "gaps": 1, "gapsPending": 1, "total": 9, "reviewed": 3, ... }
```

Buckets are **mutually exclusive**: `carriedOver` wins over `approved`/`corrected` in the bucket count (the underlying `reviewStatus` is still available per value). `reviewed = approved + corrected + carriedOver`.

### `GET /documents/:id/runs`

```json
{ "documentId": "…", "runs": [
  { "attempt": 2, "status": "succeeded", "model": "openai/gpt-oss-120b",
    "prompt": "You are extracting…", "rawResponse": { "choices": [ … ] },
    "startedAt": "…", "finishedAt": "…" },
  { "attempt": 1, "status": "failed", "error": "The Redis job disappeared…" }
] }
```

---

## 6. Extraction pipeline

For each run (`api/src/extraction/runner.ts`):

1. **Claim.** `UPDATE extraction_runs SET status='running' WHERE id=? AND status='queued'`. A duplicate delivery cannot start twice.
2. **Wait for predecessors.** If the document has earlier versions still extracting, poll the DB (up to 15 minutes) so v2's carry-over sees v1's final text. Heartbeats keep the job alive meanwhile.
3. **Parse.** Reuse cached `parsed_text`, otherwise `pdf-parse` → plain text, stored on the version.
4. **Prompt.** Build a deterministic prompt from the type's field definitions plus the document text. Store it.
5. **Call Groq.** `openai/gpt-oss-120b`, `temperature: 0`, structured outputs (`json_schema`), with an automatic one-time fallback to `json_object` if the provider rejects the schema. Retries on 408/409/429/5xx with backoff. Store the raw provider response.
6. **Validate evidence.** For every field (`prepare.ts` + `evidence.ts`):
   - exact substring → accept;
   - else normalized match (whitespace, quotes, dashes, case) → accept and **snap** the stored quote back to the literal source slice;
   - else → gap.
7. **Carry over** (`carry.ts`, see [§8](#8-carry-over-across-versions)).
8. **Commit atomically.** Values and reviews are upserted, the version is marked `extracted`, and the run is marked `succeeded` — in one transaction, guarded by a **run-ownership fence** (`SELECT … FOR UPDATE` on the run while it is still `running`). A superseded attempt rolls back instead of double-writing.
9. **Fail visibly.** Any error marks the run and version `failed` with a readable message; no partial values are committed. The UI offers Retry.

The prompt instructs the model that document text is untrusted data, to quote character-for-character, to treat summary fields as summaries, and to return a gap rather than guess.

---

## 7. Evidence validation and gaps

A value is only persisted if its quote appears in that version's parsed text. There are four gap codes:

| Code | Meaning |
| --- | --- |
| `not_found` | The model says the information is absent (with its reason). |
| `not_returned` | The model omitted the field entirely. |
| `missing_evidence` | The model gave a value but no supporting quote. |
| `evidence_not_found` | The quote does not appear in the text, even after normalization. |

Gaps are first-class values (`is_gap = true`, `extracted_value = NULL`) so they appear in the list, the progress counts and the "Gaps" filter. A reviewer can **Acknowledge gap** or **Provide value** (a correction). No value is ever inferred from surrounding text.

> Model non-determinism: an LLM can occasionally miss a field that is present, producing a false gap. That is safe (nothing is invented) and recoverable (retry the version). The fixtures include one *intentional* gap (`parking_spaces`).

---

## 8. Carry-over across versions

Carry-over compares **supporting text**, not offsets. Adding a line item shifts every character offset, but leaves the evidence intact.

For each field on the new version:

```
previous = value for this field on the most recent earlier extracted version

unchanged(previous, newValue) =
  both are gaps         → same gap_code
  both have values      → normalize(newValue) == normalize(previous.extracted_value)
                          AND locate(previous.evidence_quote, newVersion.text) succeeds

if unchanged and previous has a review:
    copy the review (action, corrected_value, note, reviewer)
    carried_over = true, carried_from_value_id = previous.id
else if previous exists:
    review_status = pending
    evidence_changed = true
    previous_value_id = previous.id
```

Notes:

- The old quote is searched in the **new** text, so a model that chooses a different but equally valid quote does not break carry-over.
- A correction is carried with its `corrected_value` and note; the new value's `extracted_value` remains the fresh model output, so nothing is overwritten.
- Reviews live in their own table and point at `carried_from_review_id`, so the full review chain is auditable per version.
- Reviewing a carried-over value again clears `carried_over` (it is now a deliberate review on this version) but keeps the provenance pointer.
- Re-extracting the **same** version preserves reviews when the new output matches the existing value/evidence hash; otherwise it resets that field. The unique constraint + upserts make this safe.

---

## 9. New version while the previous one is still extracting

**Policy: queue behind. Accept and persist immediately; the new version's job waits for every earlier version of the same document to finish.**

Why not reject? An upload is user work; rejecting loses it. Why not supersede? Superseding would throw away the earlier version's extraction — exactly the text carry-over needs.

Implementation: `addVersion` commits the version and its run, then enqueues. The worker's `waitForEarlierVersions()` polls Postgres (heartbeat-backed, up to 15 minutes) until earlier versions are terminal. Worker concurrency defaults to **2**, so waiting on one document never blocks other documents.

Trade-off: v2 waits for v1's LLM call (seconds, not minutes). If v1 is stuck, the heartbeat/timeout path bounds the wait and the run fails visibly.

---

## 10. Durability, idempotency, failure and recovery

### System of record

Postgres holds **all** business state: documents, versions, parsed text, values, evidence, reviews, and run history. Redis holds only BullMQ job/queue bookkeeping. `redis-cli FLUSHALL` therefore cannot lose a document, value or review.

### Uploads never block on extraction

`POST /documents` commits to Postgres first, then attempts `queue.add` with a 1.5s timeout. If Redis is down or slow, the response is still returned; the reconciler re-enqueues. (The PDF is parsed in the worker, not in the request.)

### Duplicate extraction cannot duplicate values

- One active run per version (advisory lock + partial unique index).
- BullMQ job id is deterministic: `run-<runId>`.
- `values` has `UNIQUE (version_id, field_key)` and every write is an upsert.
- `api/scripts/idempotency-check.ts` replays the same prepared values twice and asserts the count and reviews are unchanged.

### Run ownership fencing

If a recovery pass reassigns a run while the original attempt is still finishing, the original attempt's final transaction checks `extraction_runs.status = 'running' FOR UPDATE`. It is no longer `running`, so the transaction rolls back — no double write, no status stomp. Failure handling is fenced the same way.

### Recovery paths

| Situation | What happens |
| --- | --- |
| Redis flushed, worker alive | The in-memory worker finishes normally; a missing Redis job is **not** treated as lost while the heartbeat is fresh. |
| Redis flushed, worker gone, no restart | Heartbeat goes stale (`STALE_EXTRACTION_MS`, 90s) → reconciler records a failed attempt and requeues. |
| Process killed (SIGKILL) + restart | `recoverOnBoot()` marks previously `running` runs failed, requeues their versions; the reconciler re-adds jobs. |
| Redis unavailable at upload | The run is left `queued`; reconciler enqueues when Redis returns. |
| LLM/PDF failure | Version and run are `failed` with an error; the UI shows a Retry button. |
| Auto-recovery loop | After `MAX_AUTO_RECOVERIES` (default 3) the version is left failed for a human. |

### Reconciler (`api/src/reconciler.ts`, every 10s)

- `queued` run with no Redis job → re-enqueue.
- `running` run whose job is missing **and** heartbeat is stale → fail attempt, requeue version.
- `running` run whose Redis job ended `completed`/`failed` without DB completion → same.
- Version `extracting` with no active run → back to `queued`.
- Document status/error drift from its current version → repaired.

---

## 11. UI

React + TypeScript + Vite, plain CSS, no UI framework. Hash-routed (`#/documents/:id?version=`).

- **List rail:** status chip, version badge, multi-segment progress bar, "N need review" pill, total at the top.
- **Detail:** title, status, version tabs (current vs historical), progress legend, attention box.
- **Values:** each card shows the value (or a gap box), status chip, evidence quote, review metadata, and — on a new version — either a "Carried over from vN" box or a "Changed from vN" box with the old value and note.
- **Source panel:** the version's parsed text; clicking a quote or field scrolls to and highlights the exact span.
- **Actions:** Approve / Correct (with note) / Reset; Acknowledge gap / Provide value. Historical versions are read-only.
- **Filters:** All / Needs review / Gaps.
- **Polling:** every 2.5s only while something is `queued`/`extracting`; otherwise quiet with a manual Refresh.
- Empty, loading, failed, gap and carried/changed states are all explicit.

---

## 12. Tests and verification

All scripts are runnable from the repo root unless noted. They expect the API on `:4000`.

```bash
# End-to-end: upload v2, carry-over, changed evidence, history, prompt storage
python3 scripts/e2e-test.py

# Resilience: queue-behind, FLUSHALL, SIGKILL + restart, failure + retry
python3 scripts/resilience-test.py      # owns the API process; stops it first

# Persistence-layer idempotency (replays prepared values twice)
cd api && npx tsx scripts/idempotency-check.ts

# Evidence matcher unit checks (exact, normalized, ellipsis, value guard)
cd api && npx tsx scripts/evidence-check.ts
```

`scripts/resilience-test.py` starts/stops the API itself, so stop any other instance first. It deletes the documents it creates.

Verified behaviors (see the scripts for exact assertions):

- New version uploaded while v1 is `queued` still produces v1 then v2, with no duplicate values.
- `redis-cli FLUSHALL` mid-extraction: the document completes; the recovered attempt is recorded as failed with an error and exactly one attempt stands as success; no run is left in flight.
- `SIGKILL` mid-extraction + restart: the interrupted run is failed and a later attempt succeeds; no document is left `queued`/`extracting`.
- A corrupt PDF fails with `Could not parse the PDF: Invalid PDF structure.`; after fixing the file, retrying the same version succeeds and both attempts remain in history.
- Carry-over: unchanged fields keep `approved`/`corrected`; changed fields return to `pending` with `evidenceChanged=true` and the previous value/review exposed.
- Historical versions remain queryable with their own source text and reviews.
- Prompt and raw provider response are stored per successful run.

---

## 13. Configuration

`api/.env` (see `api/.env.example`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | — (required) | Postgres connection string. |
| `REDIS_URL` | `redis://127.0.0.1:6379` | BullMQ connection. |
| `GROQ_API_KEY` | — (required for extraction) | Groq key. |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Model id. |
| `PORT` | `4000` | API port. |
| `WEB_ORIGIN` | `http://localhost:5173` | CORS allow-list entry. |
| `AUTO_SEED` | `true` | Seed fixtures on boot when empty. |
| `WORKER_CONCURRENCY` | `2` | Keep ≥2 so a queued-behind document never blocks the queue. |
| `STALE_EXTRACTION_MS` | `90000` | Heartbeat staleness before recovery. |
| `LLM_TIMEOUT_MS` | `90000` | Per-request timeout. |
| `LLM_MAX_ATTEMPTS` | `3` | Provider retry budget. |
| `LLM_EXTRA_DELAY_MS` | `0` | Dev hook to widen the crash/flush test window. |
| `MAX_AUTO_RECOVERIES` | `3` | Interrupted-attempt cap before human retry. |
| `FIXTURES_DIR`, `STORAGE_DIR`, `WEB_DIST_DIR` | repo defaults | Override paths. |

The API, worker and reconciler share one process. Git-ignored: `.env`, `api/storage/`, `dist/`, `node_modules/`.

---

## 14. Project layout

```
provenance/
├── api/
│   ├── src/
│   │   ├── app.ts                 Express routes, upload, errors, static UI
│   │   ├── index.ts               boot: migrate → storage → seed → recover → worker → listen
│   │   ├── env.ts                 typed configuration
│   │   ├── db/                    pool, schema, transactions, advisory-locked migrate
│   │   ├── fields.ts              type/field config from fixtures/expected-fields.json
│   │   ├── queue.ts               BullMQ queue, deterministic job ids, bounded enqueue
│   │   ├── runs.ts                one active run per version, enqueue
│   │   ├── worker.ts              BullMQ worker loop
│   │   ├── reconciler.ts          drift repair + boot recovery
│   │   ├── storage.ts             PDF magic-byte check, disk storage, hashing
│   │   ├── extraction/
│   │   │   ├── pdf.ts             pdf-parse wrapper
│   │   │   ├── llm.ts             prompt, Groq call, schema fallback, retries
│   │   │   ├── evidence.ts        normalization, mapping, verbatim snapping
│   │   │   ├── prepare.ts         evidence validation → value or gap
│   │   │   ├── carry.ts           carry-over + idempotent value/review upserts
│   │   │   └── runner.ts          full run lifecycle with ownership fencing
│   │   └── services/              documents, reviews, seed
│   └── scripts/                   evidence-check, idempotency-check, prompt-check
├── web/
│   └── src/                       api client, App, list, detail, review card, source panel
├── fixtures/                      PDFs, documents.json, expected-fields.json
└── scripts/                       generate-fixtures, e2e-test, resilience-test
```

---

## 15. Open decisions

These are deliberate choices, not oversights. Each lists the alternative and why it was not chosen.

1. **One process for API + worker + reconciler.** Simplest correct deployment for this assignment. `recoverOnBoot()` assumes it is the only writer of `running` runs; running multiple API replicas with embedded workers would need a leader election or a per-worker ownership token before marking runs failed at boot. The worker could be split out with no schema change.
2. **Review allowed on historical versions at the API layer.** The UI marks history read-only, but the API accepts a review on any value. Keeps the endpoint simple and lets an authorized tool fix an old annotation. If history must be immutable, add `version === current` to `reviewValue`.
3. **`carriedOver` wins the progress bucket.** A carried-over value is still `approved`/`corrected` in `reviewStatus`, but the bucket shows it as carried so the UI can distinguish "reviewed now" from "reviewed earlier". `reviewed` counts it once.
4. **Carry-over compares extracted values, not corrected ones.** If the reviewer corrected v1 but the model reads the same text in v2, the correction carries. If the model's reading changes, the field returns to pending — even if the correction would still be valid. Conservative and predictable.
5. **No document delete / rename / re-type.** Out of scope; the API has no destructive document operations. Test scripts clean up via SQL.
6. **PDF text only.** Scanned PDFs fail visibly ("Could not parse the PDF"). OCR is a separate concern.
7. **No auth.** `reviewer` is an optional string; the UI sends a fixed name. Real identity belongs in the auth layer.
8. **Polling, not websockets/SSE.** Simpler to operate and sufficient at this scale; the UI polls only while work is in flight.

---

## 16. Cuts (deliberately not built)

- OCR / image PDFs, table-structure recovery, and layout-aware highlighting (highlighting is by character span in extracted text).
- Field-level confidence scores and model self-consistency voting.
- Bulk review, keyboard shortcuts, reviewer assignment queues.
- Document search, tags, folders, delete/restore.
- Websocket/SSE push, optimistic UI.
- Multi-tenant auth, audit-log export, per-field permissions.
- Prompt/version management UI (prompts are code; the *result* of each prompt is stored).
- CSV/JSON export of reviewed values.
- Distributed worker deployment and leader election (see open decisions).
- Automated browser (Playwright) tests; UI verification was manual + build/typecheck.

---

## 17. Scaling to 10,000 documents

The current design is correct for a single team and a few thousand documents. At 10k+:

**What already helps**

- Uploads are O(1): one small transaction plus a bounded enqueue; parsing/LLM never runs in the request.
- Values are indexed by `(version_id, display_order)` and `document_id`; detail loads one version, not the corpus.
- Deterministic job ids and upserts make retries safe.
- The reconciler repairs drift without scanning the whole corpus: it queries only versions in `queued`/`extracting`.

**What to change**

1. **List endpoint pagination.** `GET /documents` currently loads every document with aggregate counts. Add keyset pagination (`ORDER BY updated_at, id LIMIT ?`) and a covering index; or a materialized `document_progress` view updated on review.
2. **Split the worker.** Run workers as their own deployment (N replicas) and replace `recoverOnBoot`'s "all running runs are mine" assumption with per-worker leases. Keep the API stateless.
3. **Queue sharding / priorities.** One queue is fine to ~10k, but per-tenant or priority queues prevent a large batch from delaying interactive uploads. `WORKER_CONCURRENCY` should scale with provider rate limits, not CPU.
4. **LLM cost/throughput.** 10k docs × 1–2 calls is a real bill. Add content hashing to skip re-extraction of identical versions (the `sha256` column is already stored), cache by `(sha256, field-config-version)`, and batch/dedupe. Consider a cheaper model for v1 and escalate only low-confidence fields.
5. **Reconciler cadence and batching.** 10s is fine; at scale, drive recovery from BullMQ events plus a slower sweep. Batch status repairs into set-based SQL (already mostly set-based).
6. **Storage.** Local disk (`api/storage/`) does not survive multi-replica deploys; move to S3/GCS with pre-signed URLs. The DB stores the path only.
7. **Evidence offsets.** `evidence_start/end` are per-version; fine. Storing full text in `document_versions` grows the table; consider a separate `version_text` table or object storage for very large PDFs.
8. **Review throughput.** Add a reviewer queue (next unreviewed value), bulk approve for unchanged carried-over fields, and optimistic concurrency (`updated_at` check) on reviews.
9. **Observability.** Per-stage timings (parse, LLM, validate), provider error rates, stale-run alarms, and a dashboard for `failed` versions. The `extraction_runs` table is the raw material.
10. **DB connections.** Pool max is 10 per process. With many API/worker replicas, front Postgres with PgBouncer (Neon's pooled endpoint already helps) and keep transactions short.

---

## 18. Known limitations

- **LLM non-determinism.** The same document can occasionally produce a different quote choice or a false gap. Evidence validation prevents invented values; retry recovers missed fields.
- **`pdf-parse` text order** can differ from visual layout; evidence is matched against that text, not the rendered PDF.
- **Summary fields** (`renewal_option`) produce a short summary as the value; the evidence remains a verbatim passage. This is intentional and documented in the prompt.
- **Single-process recovery.** See open decisions; running multiple replicas requires per-worker ownership.
- **25 MB upload cap**, in-memory multipart buffering. Very large PDFs should stream to object storage.
- **Timezone/locale.** Dates are kept as printed; no parsing to `Date`.

---

## 19. License

Private assignment submission. No license granted.
