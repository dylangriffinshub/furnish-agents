import { pool } from '../db/pool.js';
import { config } from '../config/index.js';
import { logger, newCorrelationId } from '../lib/logger.js';
import { recordEvent } from '../lib/events.js';
import { runStructured } from '../agents/llm.js';
import { embed, toVectorLiteral } from '../lib/embedding.js';
import {
  DesignProposalSchema,
  type DesignRequest,
  type DesignProposal,
  type HardConstraints,
} from '../lib/schemas.js';

/**
 * Design agent: filter -> rank -> compose.
 *
 * Stage 1 (deterministic SQL): candidates that FIT the room, are within budget
 *   allocation, and are in stock / lead time under limit, and exclude any
 *   product using an excluded material. The model NEVER sees products that
 *   violate hard constraints.
 * Stage 2 (pgvector ranking): cosine similarity between the user's style
 *   profile embedding and each product's style embedding.
 * Stage 3 (composition): the agent (or deterministic stub) picks one product
 *   per category slot with a one-line "why" and 1-2 alternatives.
 *
 * Guardrail: a validation processor confirms the final proposal violates ZERO
 * hard constraints before it reaches the user. A violation is a bug — logged,
 * auto-retried once with the violation named, and on a second violation returns
 * a graceful failure rather than a bad proposal.
 */

// Which categories a room type wants, with a budget share each.
const ROOM_SLOTS: Record<string, Array<{ slot: string; category: string; share: number }>> = {
  living_room: [
    { slot: 'seating', category: 'sofa', share: 0.4 },
    { slot: 'accent_chair', category: 'chair', share: 0.15 },
    { slot: 'coffee_table', category: 'table', share: 0.15 },
    { slot: 'lighting', category: 'lighting', share: 0.1 },
    { slot: 'rug', category: 'rug', share: 0.2 },
  ],
  bedroom: [
    { slot: 'lounge_chair', category: 'chair', share: 0.3 },
    { slot: 'nightstand', category: 'table', share: 0.25 },
    { slot: 'lighting', category: 'lighting', share: 0.2 },
    { slot: 'rug', category: 'rug', share: 0.25 },
  ],
  cafe: [
    { slot: 'seating', category: 'chair', share: 0.4 },
    { slot: 'tables', category: 'table', share: 0.35 },
    { slot: 'lighting', category: 'lighting', share: 0.25 },
  ],
};

interface Candidate {
  id: number;
  name: string;
  category: string;
  price: number;
  width_cm: number | null;
  depth_cm: number | null;
  materials: string[];
  style_similarity: number;
  lead_time_days: number | null;
  stock_status: string;
}

/** Stage 1+2: deterministic SQL filter + pgvector ranking for one slot. */
export async function candidatesForSlot(
  category: string,
  constraints: HardConstraints,
  budgetForSlot: number,
  styleVec: number[],
): Promise<Candidate[]> {
  // Clearance rule: item footprint must fit inside the room with a 20cm margin.
  const maxWidth = constraints.room_width_cm - 20;
  const maxDepth = constraints.room_depth_cm - 20;

  const excludeClause =
    constraints.exclude_materials.length > 0
      ? `AND NOT (p.materials && $6::text[])`
      : '';

  const params: unknown[] = [
    category,
    maxWidth,
    maxDepth,
    budgetForSlot,
    toVectorLiteral(styleVec),
  ];
  if (constraints.exclude_materials.length > 0) params.push(constraints.exclude_materials);

  const leadClause = constraints.max_lead_time_days
    ? `AND (p.stock_status='in_stock' OR (p.lead_time_days IS NOT NULL AND p.lead_time_days <= ${Number(
        constraints.max_lead_time_days,
      )}))`
    : `AND p.stock_status <> 'out_of_stock'`;

  const { rows } = await pool.query<Candidate & { style_dist: number | null }>(
    `SELECT p.id, p.name, p.category, p.price, p.width_cm, p.depth_cm, p.materials,
            p.lead_time_days, p.stock_status,
            (e.embedding <=> $5::vector) AS style_dist
     FROM products p
     LEFT JOIN product_embeddings e ON e.product_id = p.id
     WHERE p.archived_at IS NULL
       AND p.category = $1
       AND (p.width_cm IS NULL OR p.width_cm <= $2)
       AND (p.depth_cm IS NULL OR p.depth_cm <= $3)
       AND p.price <= $4
       ${leadClause}
       ${excludeClause}
     ORDER BY (e.embedding <=> $5::vector) ASC NULLS LAST, p.price ASC
     LIMIT 8`,
    params,
  );

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    category: r.category,
    price: Number(r.price),
    width_cm: r.width_cm == null ? null : Number(r.width_cm),
    depth_cm: r.depth_cm == null ? null : Number(r.depth_cm),
    materials: r.materials,
    lead_time_days: r.lead_time_days,
    stock_status: r.stock_status,
    style_similarity: r.style_dist == null ? 0 : 1 - Number(r.style_dist),
  }));
}

const PROPOSAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          slot: { type: 'string' },
          product_id: { type: 'integer' },
          name: { type: 'string' },
          category: { type: 'string' },
          price: { type: 'number' },
          why: { type: 'string' },
          alternatives: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                product_id: { type: 'integer' },
                name: { type: 'string' },
                price: { type: 'number' },
              },
              required: ['product_id', 'name', 'price'],
            },
          },
        },
        required: ['slot', 'product_id', 'name', 'category', 'price', 'why', 'alternatives'],
      },
    },
    total_price: { type: 'number' },
    rationale: { type: 'string' },
  },
  required: ['items', 'total_price', 'rationale'],
};

export interface DesignResult {
  ok: boolean;
  proposal?: DesignProposal;
  message?: string;
  correlationId: string;
}

export async function generateDesign(
  request: DesignRequest,
  userId: number | null,
): Promise<DesignResult> {
  const correlationId = newCorrelationId('design');
  const log = logger.child({ correlationId, agent: 'design' });

  const roomType = request.room_type.toLowerCase();
  const slots = ROOM_SLOTS[roomType] ?? ROOM_SLOTS.living_room!;
  const styleVec = embed(request.style_preferences || roomType);

  // Build per-slot candidate pools (Stage 1 + 2). The model only ever sees
  // constraint-satisfying products.
  const slotCandidates: Record<string, Candidate[]> = {};
  for (const s of slots) {
    slotCandidates[s.slot] = await candidatesForSlot(
      s.category,
      request.constraints,
      request.constraints.budget_total * s.share,
      styleVec,
    );
  }

  const compose = async (violationNote?: string): Promise<DesignProposal> => {
    const result = await runStructured<DesignProposal>({
      agent: 'design.compose',
      system: composeSystem(),
      user: composeUser(request, slots, slotCandidates, violationNote),
      schema: PROPOSAL_SCHEMA,
      correlationId,
      stub: () => stubCompose(slots, slotCandidates, request),
    });
    return result.data;
  };

  // Compose, then run the hard-constraint guardrail. Retry once on violation.
  let proposal = await compose();
  let violations = checkHardConstraints(proposal, request.constraints, slotCandidates);
  if (violations.length > 0) {
    log.warn({ violations }, 'proposal violated hard constraints; auto-retrying once');
    proposal = await compose(`Previous attempt violated: ${violations.join('; ')}`);
    violations = checkHardConstraints(proposal, request.constraints, slotCandidates);
  }

  if (violations.length > 0) {
    // Never surface a constraint-violating proposal.
    log.error({ violations }, 'proposal still violates constraints after retry; failing gracefully');
    await recordEvent({
      actorType: 'agent',
      actorId: `design:${correlationId}`,
      action: 'design_guardrail_failed',
      entityType: 'design_proposal',
      correlationId,
      after: { violations },
    });
    return {
      ok: false,
      message: `Could not compose a proposal that satisfies all constraints (${violations.join('; ')}). Try relaxing the budget or lead-time limit.`,
      correlationId,
    };
  }

  const validated = DesignProposalSchema.parse(proposal);

  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO design_proposals(user_id, request, proposal) VALUES ($1,$2,$3) RETURNING id`,
    [userId, JSON.stringify(request), JSON.stringify(validated)],
  );
  await recordEvent({
    actorType: 'agent',
    actorId: `design:${correlationId}`,
    action: 'design_proposal_created',
    entityType: 'design_proposal',
    entityId: rows[0]!.id,
    correlationId,
    after: { total: validated.total_price, items: validated.items.length },
  });

  log.info({ items: validated.items.length, total: validated.total_price }, 'design proposal created');
  return { ok: true, proposal: validated, correlationId };
}

/** Guardrail: every item must be in its slot's candidate pool (which already
 * encodes all hard constraints), and the total must be within budget. */
export function checkHardConstraints(
  proposal: DesignProposal,
  constraints: HardConstraints,
  slotCandidates: Record<string, Candidate[]>,
): string[] {
  const violations: string[] = [];
  // An empty proposal is not a valid design — it means nothing fit the
  // constraints (e.g. budget too low). Fail gracefully rather than returning
  // a zero-item "proposal".
  if (proposal.items.length === 0) {
    violations.push('no products satisfy the constraints (budget or room size too tight)');
  }
  for (const item of proposal.items) {
    const pool = slotCandidates[item.slot] ?? [];
    const match = pool.find((c) => c.id === item.product_id);
    if (!match) {
      violations.push(
        `item in slot "${item.slot}" (product ${item.product_id}) is not a constraint-satisfying candidate`,
      );
    }
  }
  const total = proposal.items.reduce((sum, i) => sum + i.price, 0);
  if (total > constraints.budget_total + 0.01) {
    violations.push(`total ${total.toFixed(2)} exceeds budget ${constraints.budget_total}`);
  }
  return violations;
}

function composeSystem(): string {
  return `You are an interior design agent. You are given, per slot, a pool of
products that ALREADY satisfy every hard constraint (dimensions, budget, stock).
Pick exactly one product per slot to form a coherent set with consistent palette
and materials and sensible scale relationships. Give a one-line "why" per pick
and up to 2 alternatives (from the same pool). The sum of chosen prices must not
exceed the total budget. Return JSON matching the schema. Model id: ${config.llm.modelId}.`;
}

function composeUser(
  request: DesignRequest,
  slots: Array<{ slot: string; category: string; share: number }>,
  pools: Record<string, Candidate[]>,
  violationNote?: string,
): string {
  const lines = [`Room: ${request.room_type}. Style: ${request.style_preferences}.`,
    `Budget: ${request.constraints.budget_total}.`];
  if (violationNote) lines.push(`IMPORTANT: ${violationNote}. Choose only from the pools below.`);
  for (const s of slots) {
    lines.push(`\nSlot "${s.slot}" (${s.category}) candidates:`);
    for (const c of pools[s.slot] ?? []) {
      lines.push(`  - id=${c.id} "${c.name}" $${c.price} materials=${c.materials.join('/')} style_sim=${c.style_similarity.toFixed(2)}`);
    }
  }
  return lines.join('\n');
}

/** Deterministic composer: pick the best-style candidate per slot that keeps
 * the running total within budget; fill alternatives from the rest. */
function stubCompose(
  slots: Array<{ slot: string; category: string; share: number }>,
  pools: Record<string, Candidate[]>,
  request: DesignRequest,
): DesignProposal {
  const items: DesignProposal['items'] = [];
  let remaining = request.constraints.budget_total;
  for (const s of slots) {
    const pool = (pools[s.slot] ?? []).slice().sort((a, b) => b.style_similarity - a.style_similarity);
    const pick = pool.find((c) => c.price <= remaining);
    if (!pick) continue;
    remaining -= pick.price;
    const alts = pool.filter((c) => c.id !== pick.id).slice(0, 2);
    items.push({
      slot: s.slot,
      product_id: pick.id,
      name: pick.name,
      category: pick.category as DesignProposal['items'][number]['category'],
      price: pick.price,
      why: `Best style match for the ${s.slot} within its budget share (${pick.materials.join(', ')}).`,
      alternatives: alts.map((a) => ({ product_id: a.id, name: a.name, price: a.price })),
    });
  }
  const total = items.reduce((sum, i) => sum + i.price, 0);
  return {
    items,
    total_price: Math.round(total * 100) / 100,
    rationale: `A coherent ${request.room_type} set emphasizing ${request.style_preferences || 'a consistent palette'}, within a ${request.constraints.budget_total} budget.`,
  };
}
