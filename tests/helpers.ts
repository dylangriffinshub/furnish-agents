import { pool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seed } from '../src/db/seed.js';

/**
 * Reset the database to a freshly-migrated + seeded state. Integration tests
 * call this in beforeAll so they run against a real Postgres with deterministic
 * data. Truncates all app tables (respecting the append-only events trigger by
 * disabling it for the truncate) then reseeds.
 */
export async function resetDatabase(): Promise<void> {
  await migrate();
  // Drop the append-only guard for the truncate, then restore it.
  await pool.query('ALTER TABLE events DISABLE TRIGGER events_no_delete');
  await pool.query(`
    TRUNCATE TABLE
      corrections_log, review_queue, ingestion_records, ingestion_jobs,
      po_lines, purchase_orders, approvals, notifications, design_proposals,
      budget_lines, scope_items, projects,
      product_embeddings, product_variants, products, vendors, users,
      events, llm_usage_daily, jobs
    RESTART IDENTITY CASCADE`);
  await pool.query('ALTER TABLE events ENABLE TRIGGER events_no_delete');
  await seed();
}

export { pool };
