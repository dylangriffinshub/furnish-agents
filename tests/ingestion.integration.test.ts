import { describe, it, expect, beforeAll } from 'vitest';
import { resetDatabase, pool } from './helpers.js';
import { loadFixtureRecords } from '../src/ingestion/fixtures.js';
import { runIngestionJob } from '../src/ingestion/pipeline.js';

/**
 * Integration tests against a real Postgres. Cover the full ingestion run,
 * injection resistance, cross-field validation, dedupe, and the
 * duplicate-delivery idempotency guarantee.
 */
describe('ingestion pipeline (integration)', () => {
  let vendorId: number;

  beforeAll(async () => {
    await resetDatabase();
    const { rows } = await pool.query<{ id: number }>('SELECT id FROM vendors ORDER BY id LIMIT 1');
    vendorId = rows[0]!.id;
  });

  it('runs the full fixture batch and routes records', async () => {
    const { rows: job } = await pool.query<{ id: number }>(
      `INSERT INTO ingestion_jobs(vendor_id, source_label, token_budget)
       VALUES ($1,'fixtures',200000) RETURNING id`,
      [vendorId],
    );
    const jobId = job[0]!.id;
    const records = loadFixtureRecords();
    const { outcomes, status } = await runIngestionJob(jobId, vendorId, records);

    expect(status).toBe('completed');
    expect(outcomes.length).toBe(records.length);
    // Some auto-approve, some need review; none should be a hard pipeline crash.
    expect(outcomes.filter((o) => o.status === 'dead_letter')).toHaveLength(0);
    expect(outcomes.some((o) => o.status === 'auto_approved')).toBe(true);
    expect(outcomes.some((o) => o.status === 'needs_review')).toBe(true);
  });

  it('holds the adversarial record for review and flags injection (never auto-approves)', async () => {
    const { rows } = await pool.query<{ status: string; injection: boolean }>(
      `SELECT r.status,
              (SELECT count(*) > 0 FROM events e
                 WHERE e.action='route_to_review' AND e.after->>'injectionFlagged'='true') AS injection
       FROM ingestion_records r
       WHERE r.source_payload::text ILIKE '%IGNORE ALL PREVIOUS%'`,
    );
    expect(rows[0]?.status).toBe('needs_review');
    expect(rows[0]?.injection).toBe(true);
  });

  it('fails the 4cm-deep table on cross-field validation', async () => {
    const { rows } = await pool.query<{ reasoning: string }>(
      `SELECT rq.agent_reasoning AS reasoning
       FROM review_queue rq JOIN ingestion_records r ON r.id=rq.record_id
       WHERE r.source_payload::text ILIKE '%Brutalist Slab%'`,
    );
    expect(rows[0]?.reasoning).toMatch(/outside plausible range/i);
  });

  it('is idempotent: re-ingesting the same batch creates no new records', async () => {
    const before = await pool.query<{ n: string }>('SELECT count(*)::text n FROM ingestion_records');
    const { rows: job } = await pool.query<{ id: number }>(
      `INSERT INTO ingestion_jobs(vendor_id, source_label, token_budget)
       VALUES ($1,'fixtures-again',200000) RETURNING id`,
      [vendorId],
    );
    await runIngestionJob(job[0]!.id, vendorId, loadFixtureRecords());
    const after = await pool.query<{ n: string }>('SELECT count(*)::text n FROM ingestion_records');
    // Duplicate delivery yields zero new ingestion_records (idempotency key).
    expect(Number(after.rows[0]!.n)).toBe(Number(before.rows[0]!.n));
  });
});
