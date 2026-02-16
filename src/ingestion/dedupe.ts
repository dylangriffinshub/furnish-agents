import type { PoolClient } from '../db/pool.js';
import { pool } from '../db/pool.js';
import { embed, toVectorLiteral } from '../lib/embedding.js';
import type { CanonicalProduct } from '../lib/schemas.js';

/**
 * Dedupe a candidate product against the existing catalog using two signals:
 *  - pg_trgm name similarity (catches renamed duplicates)
 *  - embedding cosine on the style descriptor (catches semantic near-dupes)
 * A match on either above threshold flags the record as a likely duplicate.
 */
export interface DedupeMatch {
  productId: number;
  name: string;
  nameSimilarity: number;
  styleSimilarity: number;
}

const NAME_SIM_THRESHOLD = 0.5;
const STYLE_SIM_THRESHOLD = 0.9;

export async function findDuplicate(
  candidate: CanonicalProduct,
  client?: PoolClient,
): Promise<DedupeMatch | null> {
  const runner = client ?? pool;
  const vec = toVectorLiteral(embed(candidate.style_descriptor ?? candidate.name));

  // Name trigram similarity + embedding cosine distance in one pass.
  const { rows } = await runner.query<{
    id: number;
    name: string;
    name_sim: number;
    style_dist: number | null;
  }>(
    `SELECT p.id, p.name,
            similarity(p.name, $1) AS name_sim,
            (e.embedding <=> $2::vector) AS style_dist
     FROM products p
     LEFT JOIN product_embeddings e ON e.product_id = p.id
     WHERE p.archived_at IS NULL
       AND p.category = $3
       AND (similarity(p.name, $1) > $4
            OR (e.embedding IS NOT NULL AND (e.embedding <=> $2::vector) < $5))
     ORDER BY GREATEST(similarity(p.name, $1), 1 - COALESCE(e.embedding <=> $2::vector, 1)) DESC
     LIMIT 1`,
    [candidate.name, vec, candidate.category, NAME_SIM_THRESHOLD, 1 - STYLE_SIM_THRESHOLD],
  );

  const row = rows[0];
  if (!row) return null;
  const styleSim = row.style_dist == null ? 0 : 1 - row.style_dist;
  return {
    productId: row.id,
    name: row.name,
    nameSimilarity: Number(row.name_sim),
    styleSimilarity: styleSim,
  };
}

export const _thresholds = { NAME_SIM_THRESHOLD, STYLE_SIM_THRESHOLD };
