import { pool } from '../db/pool.js';
import { logger } from './logger.js';

/**
 * Postgres-backed job queue. No fire-and-forget async work anywhere — jobs
 * survive process restarts, retry with exponential backoff + jitter, and land
 * in a dead_letter state after max_attempts so a poison job never blocks the
 * queue and is visible/replayable.
 *
 * Jobs are claimed with SELECT ... FOR UPDATE SKIP LOCKED so concurrent
 * workers never grab the same job.
 */
export interface Job {
  id: number;
  queue: string;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
}

export async function enqueue(queue: string, payload: unknown, maxAttempts = 5): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO jobs(queue, payload, max_attempts) VALUES ($1,$2,$3) RETURNING id`,
    [queue, JSON.stringify(payload), maxAttempts],
  );
  return rows[0]!.id;
}

/** Claim the next runnable job on a queue, or null if none. */
export async function claimNext(queue: string, workerId: string): Promise<Job | null> {
  const { rows } = await pool.query<{
    id: number;
    queue: string;
    payload: unknown;
    attempts: number;
    max_attempts: number;
  }>(
    `UPDATE jobs SET status='running', locked_at=now(), locked_by=$2, attempts=attempts+1
     WHERE id = (
       SELECT id FROM jobs
       WHERE queue=$1 AND status='queued' AND run_after <= now()
       ORDER BY id
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     RETURNING id, queue, payload, attempts, max_attempts`,
    [queue, workerId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    queue: row.queue,
    payload: row.payload,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
  };
}

export async function markSucceeded(jobId: number): Promise<void> {
  await pool.query(`UPDATE jobs SET status='succeeded', locked_at=null, locked_by=null WHERE id=$1`, [
    jobId,
  ]);
}

/**
 * Fail a job. If attempts remain, requeue with exponential backoff + jitter.
 * Otherwise move to dead_letter.
 */
export async function markFailed(job: Job, error: string): Promise<'retry' | 'dead_letter'> {
  if (job.attempts >= job.maxAttempts) {
    await pool.query(`UPDATE jobs SET status='dead_letter', last_error=$2 WHERE id=$1`, [
      job.id,
      error,
    ]);
    logger.error({ jobId: job.id, queue: job.queue, error }, 'job dead-lettered');
    return 'dead_letter';
  }
  const base = 2 ** job.attempts; // seconds
  const jitter = Math.random();
  const delaySeconds = Math.min(base + jitter, 300);
  await pool.query(
    `UPDATE jobs SET status='queued', run_after=now() + ($2 || ' seconds')::interval,
       last_error=$3, locked_at=null, locked_by=null WHERE id=$1`,
    [job.id, String(delaySeconds), error],
  );
  logger.warn({ jobId: job.id, attempt: job.attempts, delaySeconds }, 'job requeued with backoff');
  return 'retry';
}

/** Replay dead-lettered jobs (operator action / RUNBOOK). */
export async function replayDeadLetters(queue: string): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE jobs SET status='queued', attempts=0, run_after=now(), last_error=null
     WHERE queue=$1 AND status='dead_letter'`,
    [queue],
  );
  return rowCount ?? 0;
}

export async function queueDepth(queue: string): Promise<{ queued: number; dead: number }> {
  const { rows } = await pool.query<{ status: string; count: string }>(
    `SELECT status, count(*)::text FROM jobs WHERE queue=$1 GROUP BY status`,
    [queue],
  );
  let queued = 0;
  let dead = 0;
  for (const r of rows) {
    if (r.status === 'queued' || r.status === 'running') queued += Number(r.count);
    if (r.status === 'dead_letter') dead += Number(r.count);
  }
  return { queued, dead };
}
