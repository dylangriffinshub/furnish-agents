import type { PoolClient } from '../db/pool.js';
import { pool } from '../db/pool.js';

/**
 * Append to the audit trail. Every agent write and every human decision goes
 * through here. The events table is append-only (enforced by DB trigger), so
 * this is insert-only by construction.
 *
 * Pass a client to write inside the caller's transaction — agent writes record
 * their event in the SAME transaction as the mutation, so the audit trail can
 * never diverge from what actually happened.
 */
export interface AuditEvent {
  actorType: 'user' | 'agent' | 'system';
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: number | null;
  correlationId?: string | null;
  before?: unknown;
  after?: unknown;
}

export async function recordEvent(evt: AuditEvent, client?: PoolClient): Promise<void> {
  const runner = client ?? pool;
  await runner.query(
    `INSERT INTO events
       (actor_type, actor_id, action, entity_type, entity_id, correlation_id, before, after)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      evt.actorType,
      evt.actorId ?? null,
      evt.action,
      evt.entityType,
      evt.entityId ?? null,
      evt.correlationId ?? null,
      evt.before === undefined ? null : JSON.stringify(evt.before),
      evt.after === undefined ? null : JSON.stringify(evt.after),
    ],
  );
}
