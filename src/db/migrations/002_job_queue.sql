-- 002_job_queue.sql — Postgres-backed job queue.
-- Work survives process restarts, supports retries with backoff, and has a
-- dead-letter state. Claimed with FOR UPDATE SKIP LOCKED so multiple workers
-- never pick the same job.

CREATE TABLE jobs (
  id             bigserial PRIMARY KEY,
  queue          text NOT NULL,
  payload        jsonb NOT NULL,
  status         text NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'dead_letter')),
  attempts       integer NOT NULL DEFAULT 0,
  max_attempts   integer NOT NULL DEFAULT 5,
  run_after      timestamptz NOT NULL DEFAULT now(),   -- backoff target
  locked_at      timestamptz,
  locked_by      text,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_claimable_idx ON jobs(queue, status, run_after)
  WHERE status = 'queued';

CREATE OR REPLACE FUNCTION jobs_set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER jobs_updated BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_set_updated_at();
