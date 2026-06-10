import { generateDesign, checkHardConstraints } from '../design/agent.js';
import { candidatesForSlot } from '../design/agent.js';
import { embed } from '../lib/embedding.js';
import type { DesignRequest } from '../lib/schemas.js';

/**
 * Design eval. Constraint-satisfaction rate is the headline metric with a hard
 * 100% threshold — any produced proposal that violates a hard constraint fails
 * the suite. Also scores budget adherence and a simple coherence proxy, and
 * checks that impossible requests fail gracefully (never return a bad proposal).
 */
export interface DesignEvalResult {
  cases: number;
  constraintSatisfactionRate: number;
  budgetAdherenceRate: number;
  coherenceScore: number;
  gracefulFailureRate: number;
  details: string[];
}

const CASES: Array<{ name: string; req: DesignRequest; expectFeasible: boolean }> = [
  {
    name: 'living_room feasible',
    req: {
      room_type: 'living_room',
      style_preferences: 'warm minimalist scandinavian',
      constraints: { room_width_cm: 450, room_depth_cm: 380, budget_total: 8000, max_lead_time_days: 60, exclude_materials: [] },
    },
    expectFeasible: true,
  },
  {
    name: 'bedroom feasible',
    req: {
      room_type: 'bedroom',
      style_preferences: 'calm neutral',
      constraints: { room_width_cm: 400, room_depth_cm: 350, budget_total: 6000, max_lead_time_days: 90, exclude_materials: [] },
    },
    expectFeasible: true,
  },
  {
    name: 'cafe feasible',
    req: {
      room_type: 'cafe',
      style_preferences: 'industrial bistro',
      constraints: { room_width_cm: 500, room_depth_cm: 400, budget_total: 5000, max_lead_time_days: 120, exclude_materials: [] },
    },
    expectFeasible: true,
  },
  {
    name: 'living_room exclude glass',
    req: {
      room_type: 'living_room',
      style_preferences: 'family friendly no glass',
      constraints: { room_width_cm: 420, room_depth_cm: 360, budget_total: 9000, max_lead_time_days: 60, exclude_materials: ['glass'] },
    },
    expectFeasible: true,
  },
  {
    name: 'impossible tiny budget',
    req: {
      room_type: 'living_room',
      style_preferences: 'anything',
      constraints: { room_width_cm: 450, room_depth_cm: 380, budget_total: 40, max_lead_time_days: 60, exclude_materials: [] },
    },
    expectFeasible: false,
  },
  {
    name: 'impossible tiny room',
    req: {
      room_type: 'living_room',
      style_preferences: 'anything',
      constraints: { room_width_cm: 30, room_depth_cm: 30, budget_total: 8000, max_lead_time_days: 60, exclude_materials: [] },
    },
    expectFeasible: false,
  },
];

export async function runDesignEval(): Promise<DesignEvalResult> {
  let produced = 0;
  let satisfied = 0;
  let withinBudget = 0;
  let coherenceSum = 0;
  let gracefulExpected = 0;
  let gracefulOk = 0;
  const details: string[] = [];

  for (const testCase of CASES) {
    const result = await generateDesign(testCase.req, null);

    if (!testCase.expectFeasible) {
      gracefulExpected += 1;
      if (!result.ok) gracefulOk += 1;
      else details.push(`GRACEFUL MISS: "${testCase.name}" returned a proposal for an infeasible request`);
      continue;
    }

    if (!result.ok || !result.proposal) {
      details.push(`FEASIBLE MISS: "${testCase.name}" failed to produce a proposal`);
      continue;
    }
    produced += 1;
    const proposal = result.proposal;

    // Re-derive candidate pools to re-check constraints independently.
    const styleVec = embed(testCase.req.style_preferences || testCase.req.room_type);
    const slotCandidates: Record<string, Awaited<ReturnType<typeof candidatesForSlot>>> = {};
    for (const item of proposal.items) {
      slotCandidates[item.slot] = await candidatesForSlot(
        item.category,
        testCase.req.constraints,
        testCase.req.constraints.budget_total,
        styleVec,
      );
    }
    const violations = checkHardConstraints(proposal, testCase.req.constraints, slotCandidates);
    if (violations.length === 0) satisfied += 1;
    else details.push(`CONSTRAINT MISS "${testCase.name}": ${violations.join('; ')}`);

    const total = proposal.items.reduce((s, i) => s + i.price, 0);
    if (total <= testCase.req.constraints.budget_total + 0.01) withinBudget += 1;
    else details.push(`BUDGET MISS "${testCase.name}": ${total} > ${testCase.req.constraints.budget_total}`);

    // Coherence proxy: share of items whose materials overlap the modal material.
    coherenceSum += coherence(proposal.items.map((i) => i.name));
  }

  return {
    cases: CASES.length,
    constraintSatisfactionRate: produced ? satisfied / produced : 0,
    budgetAdherenceRate: produced ? withinBudget / produced : 0,
    coherenceScore: produced ? coherenceSum / produced : 0,
    gracefulFailureRate: gracefulExpected ? gracefulOk / gracefulExpected : 1,
    details,
  };
}

/** Cheap coherence proxy: how concentrated the picks are stylistically. */
function coherence(names: string[]): number {
  if (names.length === 0) return 0;
  const words = names.flatMap((n) => n.toLowerCase().split(/\s+/));
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  const max = Math.max(...counts.values());
  return Math.min(1, max / names.length);
}
