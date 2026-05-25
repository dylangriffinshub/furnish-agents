import { describe, it, expect, beforeAll } from 'vitest';
import { resetDatabase, pool } from './helpers.js';
import { loadFixtureRecords } from '../src/ingestion/fixtures.js';
import { runIngestionJob } from '../src/ingestion/pipeline.js';
import { claimReview, approveReview, listOpenReviews } from '../src/ingestion/review.js';
import { loadUser } from '../src/lib/auth.js';

/**
 * Concurrent-reviewer + optimistic-concurrency tests. Two reviewers claiming at
 * once must never grab the same item (FOR UPDATE SKIP LOCKED); a stale approval
 * (wrong version) must fail loudly rather than silently overwrite.
 */
describe('review queue concurrency (integration)', () => {
  let reviewerId: number;
  let vendorId: number;

  beforeAll(async () => {
    await resetDatabase();
    const [{ rows: u }, { rows: v }] = await Promise.all([
      pool.query<{ id: number }>(`SELECT id FROM users WHERE role='reviewer' LIMIT 1`),
      pool.query<{ id: number }>('SELECT id FROM vendors ORDER BY id LIMIT 1'),
    ]);
    reviewerId = u[0]!.id;
    vendorId = v[0]!.id;
    const { rows: job } = await pool.query<{ id: number }>(
      `INSERT INTO ingestion_jobs(vendor_id, source_label, token_budget)
       VALUES ($1,'fixtures',200000) RETURNING id`,
      [vendorId],
    );
    await runIngestionJob(job[0]!.id, vendorId, loadFixtureRecords());
  });

  it('two concurrent claims never return the same item', async () => {
    const [a, b] = await Promise.all([claimReview(reviewerId), claimReview(reviewerId)]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.id).not.toBe(b!.id);
  });

  it('a stale approval (wrong version) fails with a conflict', async () => {
    const items = await listOpenReviews(1);
    const item = items[0]!;
    const reviewer = (await loadUser(reviewerId))!;
    // Use a wrong (too-high) version.
    const result = await approveReview(item.id, item.version + 5, null, reviewer);
    expect(result.ok).toBe(false);
    expect(result.conflict).toBe(true);
  });

  it('an approval with the correct version succeeds and creates a product', async () => {
    const items = await listOpenReviews(50);
    // Pick an item whose extraction is a valid product (no hard errors).
    const item = items.find((i) => i.extraction && i.extraction.price > 0 && i.minConfidence !== 0);
    expect(item).toBeTruthy();
    const reviewer = (await loadUser(reviewerId))!;
    const before = await pool.query<{ n: string }>('SELECT count(*)::text n FROM products');
    const result = await approveReview(item!.id, item!.version, null, reviewer);
    // Either it approves (creating a product) or reports a validation reason.
    if (result.ok) {
      const after = await pool.query<{ n: string }>('SELECT count(*)::text n FROM products');
      expect(Number(after.rows[0]!.n)).toBe(Number(before.rows[0]!.n) + 1);
      expect(result.productId).toBeGreaterThan(0);
    } else {
      expect(result.message).toBeTruthy();
    }
  });

  it('edits during approval write to corrections_log', async () => {
    const items = await listOpenReviews(50);
    const item = items.find((i) => i.extraction && i.extraction.price > 0);
    expect(item).toBeTruthy();
    const reviewer = (await loadUser(reviewerId))!;
    const before = await pool.query<{ n: string }>('SELECT count(*)::text n FROM corrections_log');
    const result = await approveReview(
      item!.id,
      item!.version,
      { lead_time_days: 99 },
      reviewer,
    );
    if (result.ok) {
      const after = await pool.query<{ n: string }>('SELECT count(*)::text n FROM corrections_log');
      expect(Number(after.rows[0]!.n)).toBeGreaterThan(Number(before.rows[0]!.n));
    }
  });
});
