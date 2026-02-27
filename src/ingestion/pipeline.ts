import crypto from 'node:crypto';
import { pool, withTransaction } from '../db/pool.js';
import { config } from '../config/index.js';
import { logger, newCorrelationId } from '../lib/logger.js';
import { recordEvent } from '../lib/events.js';
import { embed, toVectorLiteral } from '../lib/embedding.js';
import { sanitizePayload } from './sanitize.js';
import { extract } from './extract.js';
import { normalizeExtraction } from './normalize.js';
import { validateProduct, computeConfidence, type ValidationIssue } from './validate.js';
import { findDuplicate } from './dedupe.js';
import type { RawSourceRecord } from './fixtures.js';
import type { CanonicalProduct } from '../lib/schemas.js';

/**
 * The ingestion pipeline for a SINGLE record:
 *   sanitize -> extract (LLM) -> normalize -> validate -> dedupe ->
 *   confidence -> route (auto-approve | needs_review).
 *
 * Reliability properties:
 *  - Idempotency key per source record (content hash + vendor + source id):
 *    re-running a job never duplicates. The unique index enforces it.
 *  - One bad record cannot fail the batch — errors are caught and the record is
 *    dead-lettered with the error attached.
 *  - Raw source payload persisted before processing, so every record is
 *    reprocessable from the original bytes.
 *  - The adversarial fixture proves injection resistance: instruction-like text
 *    is stripped before extraction and the record does NOT auto-approve.
 */
export interface RecordOutcome {
  recordId: number;
  status: 'auto_approved' | 'needs_review' | 'dead_letter' | 'duplicate';
  minConfidence: number | null;
  issues: ValidationIssue[];
  tokens: number;
  injectionFlagged: boolean;
}

export async function processRecord(
  jobId: number,
  vendorId: number,
  vendorThreshold: number,
  source: RawSourceRecord,
  correlationId: string,
): Promise<RecordOutcome> {
  const log = logger.child({ correlationId, sourceId: source.sourceId });

  // 1. Persist raw payload first (reprocessable from original bytes).
  const idempotencyKey = `${source.sourceId}:${crypto
    .createHash('sha256')
    .update(JSON.stringify(source.raw))
    .digest('hex')
    .slice(0, 16)}`;

  const insert = await pool.query<{ id: number; existed: boolean }>(
    `INSERT INTO ingestion_records(job_id, vendor_id, idempotency_key, source_payload, status)
     VALUES ($1,$2,$3,$4,'pending')
     ON CONFLICT (vendor_id, idempotency_key) DO NOTHING
     RETURNING id, false AS existed`,
    [jobId, vendorId, idempotencyKey, JSON.stringify(source.raw)],
  );

  let recordId: number;
  if (insert.rows[0]) {
    recordId = insert.rows[0].id;
  } else {
    // Already ingested for this vendor — idempotent no-op, return prior status.
    const prior = await pool.query<{ id: number; status: string; min_confidence: number | null }>(
      `SELECT id, status, min_confidence FROM ingestion_records
       WHERE vendor_id=$1 AND idempotency_key=$2`,
      [vendorId, idempotencyKey],
    );
    const row = prior.rows[0]!;
    log.info({ recordId: row.id, status: row.status }, 'record already ingested (idempotent skip)');
    return {
      recordId: row.id,
      status: (row.status as RecordOutcome['status']) ?? 'needs_review',
      minConfidence: row.min_confidence,
      issues: [],
      tokens: 0,
      injectionFlagged: false,
    };
  }

  try {
    // 2. Sanitize (injection defense) BEFORE anything reaches the agent prompt.
    const sanitized = sanitizePayload(source.raw);
    const injectionFlagged = sanitized.flagged;

    // 3. LLM extraction (or deterministic stub).
    const { extracted, tokens } = await extract(
      sanitized.payload as Record<string, unknown>,
      correlationId,
    );

    // 4. Deterministic normalization.
    const normalized = normalizeExtraction(extracted as unknown as Record<string, unknown>);

    // 5. Deterministic validation.
    const { issues, product } = validateProduct(normalized);
    const canonical = (product ?? normalized) as CanonicalProduct;

    // 6. Dedupe against existing catalog.
    const dup = await findDuplicate(canonical);

    // 7. Confidence + routing.
    const { confidence, min } = computeConfidence(canonical, issues);

    // An injection-flagged record NEVER auto-approves, regardless of confidence.
    const allIssues: ValidationIssue[] = [...issues];
    if (injectionFlagged) {
      allIssues.push({
        field: 'source',
        severity: 'error',
        message: `instruction-like content stripped from source: ${sanitized.matches.join('; ')}`,
      });
    }
    if (dup) {
      allIssues.push({
        field: 'duplicate',
        severity: 'warning',
        message: `possible duplicate of product #${dup.productId} "${dup.name}" (name ${dup.nameSimilarity.toFixed(2)}, style ${dup.styleSimilarity.toFixed(2)})`,
      });
    }

    const hasError = allIssues.some((i) => i.severity === 'error');
    const autoApprove = !hasError && !injectionFlagged && !dup && min >= vendorThreshold;

    const status: RecordOutcome['status'] = autoApprove
      ? 'auto_approved'
      : dup
        ? 'needs_review'
        : 'needs_review';

    // 8. Persist extraction + route.
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE ingestion_records
         SET extraction=$2, confidence=$3, min_confidence=$4, status=$5
         WHERE id=$1`,
        [recordId, JSON.stringify(canonical), JSON.stringify(confidence), min, status],
      );

      if (autoApprove) {
        const productId = await insertProduct(client, vendorId, canonical, recordId);
        await client.query(`UPDATE ingestion_records SET product_id=$2 WHERE id=$1`, [
          recordId,
          productId,
        ]);
        await recordEvent(
          {
            actorType: 'agent',
            actorId: `ingestion:${correlationId}`,
            action: 'auto_approve_record',
            entityType: 'ingestion_record',
            entityId: recordId,
            correlationId,
            after: { productId, minConfidence: min },
          },
          client,
        );
      } else {
        await client.query(
          `INSERT INTO review_queue(record_id, issues, agent_reasoning, source_refs)
           VALUES ($1,$2,$3,$4)`,
          [
            recordId,
            JSON.stringify(allIssues),
            reasoningFor(canonical, allIssues, min, injectionFlagged),
            JSON.stringify([{ sourceId: source.sourceId, format: source.format }]),
          ],
        );
        await recordEvent(
          {
            actorType: 'agent',
            actorId: `ingestion:${correlationId}`,
            action: 'route_to_review',
            entityType: 'ingestion_record',
            entityId: recordId,
            correlationId,
            after: { minConfidence: min, injectionFlagged, duplicate: !!dup },
          },
          client,
        );
      }
    });

    log.info({ recordId, status, min, injectionFlagged }, 'record processed');
    return {
      recordId,
      status,
      minConfidence: min,
      issues: allIssues,
      tokens,
      injectionFlagged,
    };
  } catch (err) {
    // One bad record must not fail the batch — dead-letter it with the error.
    await pool.query(`UPDATE ingestion_records SET status='dead_letter', error=$2 WHERE id=$1`, [
      recordId,
      String(err),
    ]);
    log.error({ recordId, err: String(err) }, 'record dead-lettered');
    return {
      recordId,
      status: 'dead_letter',
      minConfidence: null,
      issues: [{ field: '(pipeline)', severity: 'error', message: String(err) }],
      tokens: 0,
      injectionFlagged: false,
    };
  }
}

/** Insert an approved product + its embedding. Bumps version on the catalog. */
export async function insertProduct(
  client: import('../db/pool.js').PoolClient,
  vendorId: number,
  p: CanonicalProduct,
  _recordId: number,
): Promise<number> {
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO products
       (vendor_id, name, brand, category, width_cm, depth_cm, height_cm, original_unit,
        materials, finishes, price, currency, lead_time_days, stock_status, images,
        style_descriptor, content_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING id`,
    [
      vendorId,
      p.name,
      p.brand ?? null,
      p.category,
      p.width_cm ?? null,
      p.depth_cm ?? null,
      p.height_cm ?? null,
      p.original_unit ?? null,
      p.materials,
      p.finishes,
      p.price,
      p.currency,
      p.lead_time_days ?? null,
      p.stock_status,
      p.images,
      p.style_descriptor ?? null,
      null,
    ],
  );
  const productId = rows[0]!.id;
  const vec = toVectorLiteral(embed(p.style_descriptor ?? p.name));
  await client.query(`INSERT INTO product_embeddings(product_id, embedding) VALUES ($1,$2::vector)`, [
    productId,
    vec,
  ]);
  return productId;
}

function reasoningFor(
  p: CanonicalProduct,
  issues: ValidationIssue[],
  min: number,
  injection: boolean,
): string {
  const parts: string[] = [];
  if (injection) parts.push('Source contained instruction-like text; stripped and held for review.');
  const errors = issues.filter((i) => i.severity === 'error');
  if (errors.length) parts.push(`Validation errors: ${errors.map((e) => e.message).join('; ')}.`);
  const warnings = issues.filter((i) => i.severity === 'warning');
  if (warnings.length) parts.push(`Warnings: ${warnings.map((w) => w.message).join('; ')}.`);
  parts.push(`Lowest field confidence ${min.toFixed(2)}. Product: ${p.name} (${p.category}), ${p.currency} ${p.price}.`);
  return parts.join(' ');
}

/** Run a full ingestion job over a set of records, enforcing the token budget. */
export async function runIngestionJob(
  jobId: number,
  vendorId: number,
  records: RawSourceRecord[],
): Promise<{ outcomes: RecordOutcome[]; tokensUsed: number; status: string }> {
  const correlationId = newCorrelationId('ingest');
  const log = logger.child({ correlationId, jobId });

  const vendor = await pool.query<{ confidence_threshold: string }>(
    'SELECT confidence_threshold FROM vendors WHERE id=$1',
    [vendorId],
  );
  const threshold = vendor.rows[0]
    ? Number(vendor.rows[0].confidence_threshold)
    : config.ingestion.confidenceThreshold;

  await pool.query(`UPDATE ingestion_jobs SET status='running' WHERE id=$1`, [jobId]);

  const outcomes: RecordOutcome[] = [];
  let tokensUsed = 0;
  let status = 'completed';

  for (const rec of records) {
    // Cost control: a job that exceeds its budget pauses and alerts rather than
    // running unbounded.
    if (tokensUsed >= config.ingestion.jobTokenBudget) {
      status = 'budget_exceeded';
      log.warn({ tokensUsed, budget: config.ingestion.jobTokenBudget }, 'job token budget exceeded; pausing');
      break;
    }
    const outcome = await processRecord(jobId, vendorId, threshold, rec, correlationId);
    outcomes.push(outcome);
    tokensUsed += outcome.tokens;
  }

  await pool.query(
    `UPDATE ingestion_jobs SET status=$2, tokens_used=$3, record_count=$4 WHERE id=$1`,
    [jobId, status, tokensUsed, outcomes.length],
  );

  await recordEvent({
    actorType: 'agent',
    actorId: `ingestion:${correlationId}`,
    action: 'ingestion_job_complete',
    entityType: 'ingestion_job',
    entityId: jobId,
    correlationId,
    after: {
      status,
      tokensUsed,
      autoApproved: outcomes.filter((o) => o.status === 'auto_approved').length,
      needsReview: outcomes.filter((o) => o.status === 'needs_review').length,
      deadLetter: outcomes.filter((o) => o.status === 'dead_letter').length,
    },
  });

  log.info({ status, tokensUsed, records: outcomes.length }, 'ingestion job finished');
  return { outcomes, tokensUsed, status };
}
