import pg from 'pg';
import { config } from '../config/index.js';

/**
 * Money is numeric in Postgres; node-pg returns numeric as a string by default
 * to avoid float precision loss. We keep that — money is handled as string ->
 * cents in the domain layer, never parsed to a JS float. But we DO want plain
 * integers (counts) and bigints-that-fit to come back as numbers.
 */
const { Pool, types } = pg;

// OID 20 = int8/bigint. Our bigints (ids) fit in Number.MAX_SAFE_INTEGER for
// the lifetime of a demo/seed dataset; parse them to numbers for ergonomics.
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export type PoolClient = pg.PoolClient;

/** Run a function inside a transaction, rolling back on any throw. */
export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
