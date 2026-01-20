import '../config/env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, closePool } from './pool.js';
import { logger } from '../lib/logger.js';

/**
 * Forward-only migration runner. Applies any .sql file in migrations/ that has
 * not yet been recorded in schema_migrations, in filename order, each in its
 * own transaction. Idempotent: re-running applies nothing new.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(here, 'migrations');

async function ensureMigrationsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name        text PRIMARY KEY,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )`);
}

export async function migrate(): Promise<string[]> {
  await ensureMigrationsTable();
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const { rows } = await pool.query<{ name: string }>('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      newlyApplied.push(file);
      logger.info({ migration: file }, 'applied migration');
    } catch (err) {
      await client.query('ROLLBACK');
      logger.error({ migration: file, err }, 'migration failed');
      throw err;
    } finally {
      client.release();
    }
  }
  return newlyApplied;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  migrate()
    .then((applied) => {
      logger.info(
        { count: applied.length, applied },
        applied.length ? 'migrations complete' : 'schema already up to date',
      );
    })
    .catch((err) => {
      logger.error({ err }, 'migration run failed');
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
