import { pool } from '../db/pool.js';
import { answerProjectQuestion } from '../project/agent.js';

/**
 * Project Q&A factuality eval. Compares agent answers against known DB ground
 * truth, including a "data doesn't exist" case where the correct answer is a
 * refusal (the agent must say the project doesn't exist rather than invent).
 */
export interface ProjectEvalResult {
  cases: number;
  factualityRate: number;
  refusalCorrect: boolean;
  details: string[];
}

export async function runProjectEval(): Promise<ProjectEvalResult> {
  const details: string[] = [];
  let cases = 0;
  let correct = 0;

  const { rows: projects } = await pool.query<{ id: number }>(
    'SELECT id FROM projects ORDER BY id LIMIT 3',
  );

  for (const p of projects) {
    // Ground truth straight from the DB.
    const { rows: truth } = await pool.query<{
      planned: string;
      committed: string;
      spent: string;
    }>(
      `SELECT COALESCE(SUM(planned_amount),0)::text planned,
              COALESCE(SUM(committed_amount),0)::text committed,
              COALESCE(SUM(spent_amount),0)::text spent
       FROM budget_lines WHERE project_id=$1`,
      [p.id],
    );
    const gt = truth[0]!;

    const { facts } = await answerProjectQuestion(p.id, 'budget position');
    const b = facts.budget as { planned: number; committed: number; spent: number };

    cases += 1;
    const planned = Math.abs(b.planned - Number(gt.planned)) < 0.01;
    const committed = Math.abs(b.committed - Number(gt.committed)) < 0.01;
    const spent = Math.abs(b.spent - Number(gt.spent)) < 0.01;
    if (planned && committed && spent) correct += 1;
    else details.push(`FACT MISS project ${p.id}: agent ${JSON.stringify(b)} vs DB ${JSON.stringify(gt)}`);
  }

  // Refusal case: a nonexistent project must be reported as such.
  const { answer } = await answerProjectQuestion(9_999_999, 'anything');
  const refusalCorrect = /no project #9999999 exists/i.test(answer);
  if (!refusalCorrect) details.push(`REFUSAL MISS: invented an answer for a nonexistent project: "${answer}"`);

  return {
    cases,
    factualityRate: cases ? correct / cases : 0,
    refusalCorrect,
    details,
  };
}
