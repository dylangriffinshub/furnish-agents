import '../config/env.js';
import crypto from 'node:crypto';
import { closePool } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { claimNext, markSucceeded, markFailed, type Job } from '../lib/queue.js';
import { loadFixtureRecords } from '../ingestion/fixtures.js';
import { runIngestionJob } from '../ingestion/pipeline.js';
import { sendProjectDigest } from '../project/agent.js';
import { pool } from '../db/pool.js';

/**
 * Queue worker. Polls the Postgres-backed job queue, executes handlers, and
 * survives restarts: because jobs live in the DB, a kill -9 mid-job leaves the
 * job in 'running' — a claim after lock timeout (or explicit requeue) re-runs it.
 * Handlers are idempotent (ingestion via idempotency keys, digests via
 * per-period notification keys), so at-least-once delivery is safe.
 */
const WORKER_ID = `worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

const HANDLERS: Record<string, (payload: unknown) => Promise<void>> = {
  ingestion: async (payload) => {
    const p = payload as { jobId?: number; vendorId: number; source: 'fixtures' };
    if (p.source === 'fixtures') {
      const records = loadFixtureRecords();
      // Create job row if not provided.
      let jobId = p.jobId;
      if (!jobId) {
        const { rows } = await pool.query<{ id: number }>(
          `INSERT INTO ingestion_jobs(vendor_id, source_label, token_budget)
           VALUES ($1,'fixtures',200000) RETURNING id`,
          [p.vendorId],
        );
        jobId = rows[0]!.id;
      }
      await runIngestionJob(jobId, p.vendorId, records);
    }
  },
  digest: async (payload) => {
    const p = payload as { projectId: number; period: string };
    await sendProjectDigest(p.projectId, p.period);
  },
};

let running = true;

async function loop(): Promise<void> {
  logger.info({ workerId: WORKER_ID }, 'worker started');
  while (running) {
    let job: Job | null = null;
    for (const queue of Object.keys(HANDLERS)) {
      job = await claimNext(queue, WORKER_ID);
      if (job) break;
    }
    if (!job) {
      await sleep(1000);
      continue;
    }
    const handler = HANDLERS[job.queue];
    try {
      if (!handler) throw new Error(`no handler for queue ${job.queue}`);
      await handler(job.payload);
      await markSucceeded(job.id);
      logger.info({ jobId: job.id, queue: job.queue }, 'job succeeded');
    } catch (err) {
      await markFailed(job, String(err));
    }
  }
  await closePool();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

process.on('SIGTERM', () => {
  logger.info('worker draining');
  running = false;
});
process.on('SIGINT', () => {
  running = false;
});

loop().catch((err) => {
  logger.error({ err: String(err) }, 'worker crashed');
  process.exitCode = 1;
});
