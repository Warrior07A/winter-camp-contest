/**
 * All durable state lives in Postgres, under its own schema so the app can share a
 * database with other projects. Redis holds only BullMQ coordination state.
 */
export const SCHEMA_SQL = `
create extension if not exists pgcrypto;
create schema if not exists provenance;

create table if not exists provenance.documents (
  id uuid primary key default gen_random_uuid(),
  source_key text unique,
  type text not null,
  title text not null,
  current_version_id uuid,
  status text not null default 'queued'
    check (status in ('queued', 'extracting', 'extracted', 'failed')),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists provenance.document_versions (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references provenance.documents(id) on delete cascade,
  version_number integer not null,
  filename text not null,
  storage_path text not null,
  sha256 text not null,
  file_size integer not null default 0,
  parsed_text text,
  status text not null default 'queued'
    check (status in ('queued', 'extracting', 'extracted', 'failed')),
  error text,
  heartbeat_at timestamptz,
  extraction_started_at timestamptz,
  extraction_finished_at timestamptz,
  llm_model text,
  llm_prompt text,
  llm_response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (document_id, version_number)
);

create index if not exists document_versions_doc_idx
  on provenance.document_versions (document_id, version_number desc);
create index if not exists document_versions_unfinished_idx
  on provenance.document_versions (status)
  where status in ('queued', 'extracting');

alter table provenance.documents
  drop constraint if exists documents_current_version_fk;
alter table provenance.documents
  add constraint documents_current_version_fk
  foreign key (current_version_id) references provenance.document_versions(id) on delete set null;

create table if not exists provenance.extraction_runs (
  id uuid primary key default gen_random_uuid(),
  version_id uuid not null references provenance.document_versions(id) on delete cascade,
  attempt integer not null,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed', 'skipped')),
  job_id text,
  error text,
  llm_model text,
  prompt text,
  raw_response jsonb,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (version_id, attempt)
);

create unique index if not exists extraction_runs_one_active_idx
  on provenance.extraction_runs (version_id)
  where status in ('queued', 'running');
create index if not exists extraction_runs_version_idx
  on provenance.extraction_runs (version_id, attempt desc);

create table if not exists provenance.values (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references provenance.documents(id) on delete cascade,
  version_id uuid not null references provenance.document_versions(id) on delete cascade,
  field_key text not null,
  field_label text not null,
  display_order integer not null default 0,
  extracted_value text,
  is_gap boolean not null default false,
  gap_code text,
  gap_reason text,
  evidence_quote text,
  evidence_start integer,
  evidence_end integer,
  evidence_hash text,
  review_status text not null default 'pending'
    check (review_status in ('pending', 'approved', 'corrected')),
  carried_over boolean not null default false,
  evidence_changed boolean not null default false,
  carried_from_value_id uuid references provenance.values(id) on delete set null,
  previous_value_id uuid references provenance.values(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (version_id, field_key)
);

alter table provenance.values
  add column if not exists evidence_changed boolean not null default false;

create index if not exists values_version_order_idx
  on provenance.values (version_id, display_order);
create index if not exists values_document_idx
  on provenance.values (document_id);

create table if not exists provenance.reviews (
  id uuid primary key default gen_random_uuid(),
  value_id uuid not null unique references provenance.values(id) on delete cascade,
  action text not null check (action in ('approved', 'corrected')),
  original_value text,
  corrected_value text,
  note text,
  reviewer text not null default 'reviewer',
  carried_over boolean not null default false,
  carried_from_review_id uuid references provenance.reviews(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
`;
