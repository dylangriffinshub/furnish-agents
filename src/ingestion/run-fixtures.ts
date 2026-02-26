import '../config/env.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool, closePool } from '../db/pool.js';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { loadFixtureRecords } from './fixtures.js';
import { runIngestionJob } from './pipeline.js';

/**
 * Create an ingestion job for the fixture set and run it. Groups fixture
 * records under a single vendor for the demo. This is the manual verification
 * entrypoint referenced in the README and used by the smoke test.
 */
export async function ingestFixtures(): Promise<{
  jobId: number;
  status: string;
  tokensUsed: number;
  counts: Record<string, number>;
}> {
  const vendor = await pool.query<{ id: number }>(
    `SELECT id FROM vendors ORDER BY id LIMIT 1`,
  );
  const vendorId = vendor.rows[0]?.id;
  if (!vendorId) throw new Error('No vendors; run seed first.');

  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO ingestion_jobs(vendor_id, source_label, token_budget)
     VALUES ($1,'fixtures',$2) RETURNING id`,
    [vendorId, config.ingestion.jobTokenBudget],
  );
  const jobId = rows[0]!.id;

  const records = loadFixtureRecords();
  const { outcomes, tokensUsed, status } = await runIngestionJob(jobId, vendorId, records);

  const counts: Record<string, number> = {};
  for (const o of outcomes) counts[o.status] = (counts[o.status] ?? 0) + 1;

  return { jobId, status, tokensUsed, counts };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  ingestFixtures()
    .then((r) => logger.info(r, 'fixture ingestion complete'))
    .catch((err) => {
      logger.error({ err: String(err) }, 'fixture ingestion failed');
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
