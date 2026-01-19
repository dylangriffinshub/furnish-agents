-- 001_init.sql — full schema for furnish-agents.
-- Forward-only. Money is numeric with an explicit currency column, never float.
-- Timestamps are timestamptz. Every table carries created_at/updated_at.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- updated_at maintenance ------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- users & roles ---------------------------------------------------------------
CREATE TABLE users (
  id            bigserial PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  display_name  text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin', 'reviewer', 'member')),
  password_hash text NOT NULL,          -- scrypt(hash):salt, app-computed
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER users_updated BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- vendors ---------------------------------------------------------------------
CREATE TABLE vendors (
  id                     bigserial PRIMARY KEY,
  name                   text NOT NULL UNIQUE,
  -- per-vendor ingestion config lives in data, not code
  confidence_threshold   numeric(3,2) NOT NULL DEFAULT 0.75,
  connector_type         text NOT NULL DEFAULT 'manual'
                         CHECK (connector_type IN ('manual', 's3_drop', 'http_pull')),
  connector_config       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER vendors_updated BEFORE UPDATE ON vendors
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- products (canonical catalog) ------------------------------------------------
CREATE TABLE products (
  id              bigserial PRIMARY KEY,
  vendor_id       bigint NOT NULL REFERENCES vendors(id),
  name            text NOT NULL,
  brand           text,
  category        text NOT NULL,
  -- dimensions normalized to cm; original unit retained for provenance
  width_cm        numeric(8,2),
  depth_cm        numeric(8,2),
  height_cm       numeric(8,2),
  original_unit   text,
  materials       text[] NOT NULL DEFAULT '{}',
  finishes        text[] NOT NULL DEFAULT '{}',
  price           numeric(12,2) NOT NULL,
  currency        text NOT NULL DEFAULT 'USD',
  lead_time_days  integer,
  stock_status    text NOT NULL DEFAULT 'unknown'
                  CHECK (stock_status IN ('in_stock', 'out_of_stock', 'made_to_order', 'unknown')),
  images          text[] NOT NULL DEFAULT '{}',
  style_descriptor text,
  content_hash    text,                 -- dedupe/idempotency signal
  archived_at     timestamptz,          -- soft delete so POs/proposals never dangle
  version         integer NOT NULL DEFAULT 1,   -- optimistic concurrency
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_category_idx ON products(category) WHERE archived_at IS NULL;
CREATE INDEX products_name_trgm_idx ON products USING gin (name gin_trgm_ops);
CREATE TRIGGER products_updated BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE product_variants (
  id           bigserial PRIMARY KEY,
  product_id   bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku          text NOT NULL UNIQUE,
  fabric       text,
  finish       text,
  size_label   text,
  price        numeric(12,2) NOT NULL,
  currency     text NOT NULL DEFAULT 'USD',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER product_variants_updated BEFORE UPDATE ON product_variants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- style embeddings (pgvector) -------------------------------------------------
CREATE TABLE product_embeddings (
  product_id  bigint PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  embedding   vector(64) NOT NULL,      -- small dim: deterministic local embedder
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ingestion -------------------------------------------------------------------
CREATE TABLE ingestion_jobs (
  id            bigserial PRIMARY KEY,
  vendor_id     bigint NOT NULL REFERENCES vendors(id),
  source_label  text NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'running', 'completed', 'failed', 'budget_exceeded')),
  tokens_used   integer NOT NULL DEFAULT 0,
  token_budget  integer NOT NULL,
  record_count  integer NOT NULL DEFAULT 0,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER ingestion_jobs_updated BEFORE UPDATE ON ingestion_jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE ingestion_records (
  id               bigserial PRIMARY KEY,
  job_id           bigint NOT NULL REFERENCES ingestion_jobs(id) ON DELETE CASCADE,
  vendor_id        bigint NOT NULL REFERENCES vendors(id),
  -- idempotency key: content hash + vendor + source id. Re-running never dupes.
  idempotency_key  text NOT NULL,
  source_payload   jsonb NOT NULL,          -- raw bytes (parsed) for reprocessing
  extraction       jsonb,                    -- normalized canonical result
  confidence       jsonb,                    -- per-field confidence
  min_confidence   numeric(4,3),
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'auto_approved', 'needs_review',
                                     'approved', 'rejected', 'dead_letter')),
  error            text,
  product_id       bigint REFERENCES products(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vendor_id, idempotency_key)
);
CREATE INDEX ingestion_records_status_idx ON ingestion_records(status);
CREATE TRIGGER ingestion_records_updated BEFORE UPDATE ON ingestion_records
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE review_queue (
  id            bigserial PRIMARY KEY,
  record_id     bigint NOT NULL REFERENCES ingestion_records(id) ON DELETE CASCADE,
  issues        jsonb NOT NULL DEFAULT '[]'::jsonb,
  agent_reasoning text,
  source_refs   jsonb NOT NULL DEFAULT '[]'::jsonb,
  assigned_to   bigint REFERENCES users(id),
  decision      text CHECK (decision IN ('approved', 'edited', 'rejected')),
  decided_by    bigint REFERENCES users(id),
  decided_at    timestamptz,
  version       integer NOT NULL DEFAULT 1,   -- optimistic concurrency on approval
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX review_queue_open_idx ON review_queue(decision) WHERE decision IS NULL;
CREATE TRIGGER review_queue_updated BEFORE UPDATE ON review_queue
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE corrections_log (
  id            bigserial PRIMARY KEY,
  record_id     bigint NOT NULL REFERENCES ingestion_records(id),
  field         text NOT NULL,
  old_value     text,
  new_value     text,
  corrected_by  bigint NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- projects --------------------------------------------------------------------
CREATE TABLE projects (
  id            bigserial PRIMARY KEY,
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'planning'
                CHECK (status IN ('planning', 'active', 'ordering', 'complete')),
  room_type     text,
  currency      text NOT NULL DEFAULT 'USD',
  owner_id      bigint REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER projects_updated BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE scope_items (
  id          bigserial PRIMARY KEY,
  project_id  bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  category    text NOT NULL,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER scope_items_updated BEFORE UPDATE ON scope_items
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE budget_lines (
  id             bigserial PRIMARY KEY,
  project_id     bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  category       text NOT NULL,
  planned_amount numeric(12,2) NOT NULL DEFAULT 0,
  committed_amount numeric(12,2) NOT NULL DEFAULT 0,
  spent_amount   numeric(12,2) NOT NULL DEFAULT 0,
  currency       text NOT NULL DEFAULT 'USD',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER budget_lines_updated BEFORE UPDATE ON budget_lines
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE design_proposals (
  id           bigserial PRIMARY KEY,
  project_id   bigint REFERENCES projects(id) ON DELETE CASCADE,
  user_id      bigint REFERENCES users(id),
  request      jsonb NOT NULL,           -- room/budget/constraints input
  proposal     jsonb NOT NULL,           -- validated DesignProposal
  version      integer NOT NULL DEFAULT 1,
  approved_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER design_proposals_updated BEFORE UPDATE ON design_proposals
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE purchase_orders (
  id            bigserial PRIMARY KEY,
  project_id    bigint NOT NULL REFERENCES projects(id),
  vendor_id     bigint NOT NULL REFERENCES vendors(id),
  status        text NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft', 'pending_approval', 'submitted', 'cancelled')),
  total_amount  numeric(12,2) NOT NULL DEFAULT 0,
  currency      text NOT NULL DEFAULT 'USD',
  requested_by  bigint REFERENCES users(id),
  approved_by   bigint REFERENCES users(id),
  approved_at   timestamptz,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER purchase_orders_updated BEFORE UPDATE ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE po_lines (
  id           bigserial PRIMARY KEY,
  po_id        bigint NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id   bigint NOT NULL REFERENCES products(id),
  quantity     integer NOT NULL DEFAULT 1,
  unit_price   numeric(12,2) NOT NULL,
  currency     text NOT NULL DEFAULT 'USD',
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- approvals (suspend/resume for human-in-the-loop, survives restart) ----------
CREATE TABLE approvals (
  id            bigserial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('purchase_order', 'notification')),
  entity_id     bigint NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_by  bigint REFERENCES users(id),
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  decided_by    bigint REFERENCES users(id),
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_pending_idx ON approvals(status) WHERE status = 'pending';
CREATE TRIGGER approvals_updated BEFORE UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- notifications ---------------------------------------------------------------
CREATE TABLE notifications (
  id            bigserial PRIMARY KEY,
  channel       text NOT NULL,
  recipient     text NOT NULL,
  subject       text,
  body          text NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'sent', 'failed')),
  idempotency_key text UNIQUE,           -- digests are idempotent per period
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER notifications_updated BEFORE UPDATE ON notifications
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- append-only audit trail -----------------------------------------------------
CREATE TABLE events (
  id            bigserial PRIMARY KEY,
  actor_type    text NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
  actor_id      text,                    -- user id or agent+run id
  action        text NOT NULL,
  entity_type   text NOT NULL,
  entity_id     bigint,
  correlation_id text,
  before        jsonb,
  after         jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_entity_idx ON events(entity_type, entity_id);
CREATE INDEX events_correlation_idx ON events(correlation_id);

-- Enforce append-only: no updates, no deletes on the audit trail.
CREATE OR REPLACE FUNCTION events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'events is append-only; % is not permitted', TG_OP;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION events_append_only();
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION events_append_only();

-- daily LLM cost/usage rollup -------------------------------------------------
CREATE TABLE llm_usage_daily (
  day           date NOT NULL,
  agent         text NOT NULL,
  input_tokens  bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  run_count     integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, agent)
);
