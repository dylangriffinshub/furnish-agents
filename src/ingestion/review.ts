import { pool, withTransaction } from '../db/pool.js';
import { recordEvent } from '../lib/events.js';
import { insertProduct } from './pipeline.js';
import { CanonicalProductSchema, type CanonicalProduct } from '../lib/schemas.js';
import type { AuthUser } from '../lib/auth.js';

/**
 * Review-queue operations. Concurrent reviewers must not collide:
 *  - claim() uses FOR UPDATE SKIP LOCKED so two reviewers never grab the same
 *    item.
 *  - approve/reject use optimistic concurrency (a version column) so a stale
 *    decision fails loudly rather than silently overwriting.
 * Edits write to corrections_log (later used as eval data).
 */

export interface ReviewItem {
  id: number;
  recordId: number;
  issues: unknown;
  agentReasoning: string | null;
  sourceRefs: unknown;
  extraction: CanonicalProduct | null;
  minConfidence: number | null;
  vendorId: number;
  version: number;
  assignedTo: number | null;
}

export async function listOpenReviews(limit = 50): Promise<ReviewItem[]> {
  const { rows } = await pool.query(
    `SELECT rq.id, rq.record_id, rq.issues, rq.agent_reasoning, rq.source_refs,
            rq.version, rq.assigned_to,
            r.extraction, r.min_confidence, r.vendor_id
     FROM review_queue rq
     JOIN ingestion_records r ON r.id = rq.record_id
     WHERE rq.decision IS NULL
     ORDER BY r.min_confidence ASC NULLS FIRST, rq.id ASC
     LIMIT $1`,
    [limit],
  );
  return rows.map(mapRow);
}

/** Claim an item for a reviewer (row-level lock; skip already-claimed). */
export async function claimReview(reviewerId: number): Promise<ReviewItem | null> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ id: number }>(
      `SELECT rq.id FROM review_queue rq
       WHERE rq.decision IS NULL AND rq.assigned_to IS NULL
       ORDER BY rq.id
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
    );
    const id = rows[0]?.id;
    if (!id) return null;
    await client.query(`UPDATE review_queue SET assigned_to=$2 WHERE id=$1`, [id, reviewerId]);
    const full = await client.query(
      `SELECT rq.id, rq.record_id, rq.issues, rq.agent_reasoning, rq.source_refs,
              rq.version, rq.assigned_to, r.extraction, r.min_confidence, r.vendor_id
       FROM review_queue rq JOIN ingestion_records r ON r.id=rq.record_id
       WHERE rq.id=$1`,
      [id],
    );
    return mapRow(full.rows[0]);
  });
}

export interface DecisionResult {
  ok: boolean;
  conflict?: boolean;
  productId?: number;
  message?: string;
}

/** Approve a reviewed record (optionally with edits) -> product in catalog. */
export async function approveReview(
  reviewId: number,
  expectedVersion: number,
  edits: Partial<CanonicalProduct> | null,
  user: AuthUser,
): Promise<DecisionResult> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{
      id: number;
      record_id: number;
      version: number;
      vendor_id: number;
      extraction: CanonicalProduct;
    }>(
      `SELECT rq.id, rq.record_id, rq.version, r.vendor_id, r.extraction
       FROM review_queue rq JOIN ingestion_records r ON r.id=rq.record_id
       WHERE rq.id=$1 AND rq.decision IS NULL
       FOR UPDATE`,
      [reviewId],
    );
    const item = rows[0];
    if (!item) return { ok: false, message: 'review item not found or already decided' };
    // Optimistic concurrency: a stale approval fails loudly.
    if (item.version !== expectedVersion) {
      return { ok: false, conflict: true, message: 'version conflict; reload and retry' };
    }

    const merged = { ...item.extraction, ...(edits ?? {}) };
    const parsed = CanonicalProductSchema.safeParse(merged);
    if (!parsed.success) {
      return { ok: false, message: `edited product invalid: ${parsed.error.issues[0]?.message}` };
    }
    const product = parsed.data;

    // Log field-level corrections (eval data).
    if (edits) {
      for (const [field, newValue] of Object.entries(edits)) {
        const oldValue = (item.extraction as Record<string, unknown>)[field];
        if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
          await client.query(
            `INSERT INTO corrections_log(record_id, field, old_value, new_value, corrected_by)
             VALUES ($1,$2,$3,$4,$5)`,
            [item.record_id, field, stringifyVal(oldValue), stringifyVal(newValue), user.id],
          );
        }
      }
    }

    const productId = await insertProduct(client, item.vendor_id, product, item.record_id);

    await client.query(
      `UPDATE ingestion_records SET status='approved', product_id=$2, extraction=$3 WHERE id=$1`,
      [item.record_id, productId, JSON.stringify(product)],
    );
    await client.query(
      `UPDATE review_queue
       SET decision=$2, decided_by=$3, decided_at=now(), version=version+1
       WHERE id=$1`,
      [reviewId, edits ? 'edited' : 'approved', user.id],
    );
    await recordEvent(
      {
        actorType: 'user',
        actorId: String(user.id),
        action: edits ? 'approve_with_edits' : 'approve_record',
        entityType: 'review_queue',
        entityId: reviewId,
        after: { productId, edited: !!edits },
      },
      client,
    );
    return { ok: true, productId };
  });
}

export async function rejectReview(
  reviewId: number,
  expectedVersion: number,
  user: AuthUser,
): Promise<DecisionResult> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ record_id: number; version: number }>(
      `SELECT record_id, version FROM review_queue WHERE id=$1 AND decision IS NULL FOR UPDATE`,
      [reviewId],
    );
    const item = rows[0];
    if (!item) return { ok: false, message: 'review item not found or already decided' };
    if (item.version !== expectedVersion) {
      return { ok: false, conflict: true, message: 'version conflict; reload and retry' };
    }
    await client.query(`UPDATE ingestion_records SET status='rejected' WHERE id=$1`, [
      item.record_id,
    ]);
    await client.query(
      `UPDATE review_queue SET decision='rejected', decided_by=$2, decided_at=now(), version=version+1 WHERE id=$1`,
      [reviewId, user.id],
    );
    await recordEvent(
      {
        actorType: 'user',
        actorId: String(user.id),
        action: 'reject_record',
        entityType: 'review_queue',
        entityId: reviewId,
      },
      client,
    );
    return { ok: true };
  });
}

function stringifyVal(v: unknown): string {
  return v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
}

function mapRow(row: Record<string, unknown>): ReviewItem {
  return {
    id: row.id as number,
    recordId: row.record_id as number,
    issues: row.issues,
    agentReasoning: (row.agent_reasoning as string | null) ?? null,
    sourceRefs: row.source_refs,
    extraction: (row.extraction as CanonicalProduct | null) ?? null,
    minConfidence: row.min_confidence == null ? null : Number(row.min_confidence),
    vendorId: row.vendor_id as number,
    version: row.version as number,
    assignedTo: (row.assigned_to as number | null) ?? null,
  };
}
