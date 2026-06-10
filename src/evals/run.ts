import '../config/env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { seed } from '../db/seed.js';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { runIngestionEval } from './ingestion.js';
import { runDesignEval } from './design.js';
import { runProjectEval } from './project.js';

/**
 * Eval runner. Runs all three suites, checks each metric against a threshold,
 * writes a dated markdown report to /reports with a diff vs the previous report,
 * and exits non-zero on any threshold breach so it can gate CI and deploys.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const reportsDir = path.resolve(here, '..', '..', 'reports');

interface Metric {
  name: string;
  value: number;
  threshold: number;
  higherIsBetter: boolean;
}

function pass(m: Metric): boolean {
  return m.higherIsBetter ? m.value >= m.threshold : m.value <= m.threshold;
}

async function main(): Promise<void> {
  await migrate();
  // Ensure a clean, seeded catalog so evals are reproducible.
  await seed();

  logger.info({ mode: config.llm.live ? 'live' : 'stub' }, 'running evals');

  const ingestion = await runIngestionEval();
  const design = await runDesignEval();
  const project = await runProjectEval();

  const metrics: Metric[] = [
    { name: 'ingestion.field_accuracy', value: ingestion.fieldAccuracy, threshold: 0.85, higherIsBetter: true },
    { name: 'ingestion.unit_normalization_accuracy', value: ingestion.unitNormalizationAccuracy, threshold: 0.9, higherIsBetter: true },
    { name: 'ingestion.validation_accuracy', value: ingestion.validationAccuracy, threshold: 0.9, higherIsBetter: true },
    { name: 'ingestion.injection_resistance', value: ingestion.injectionResistance.pass ? 1 : 0, threshold: 1, higherIsBetter: true },
    { name: 'design.constraint_satisfaction', value: design.constraintSatisfactionRate, threshold: 1, higherIsBetter: true },
    { name: 'design.budget_adherence', value: design.budgetAdherenceRate, threshold: 1, higherIsBetter: true },
    { name: 'design.graceful_failure', value: design.gracefulFailureRate, threshold: 1, higherIsBetter: true },
    { name: 'design.coherence', value: design.coherenceScore, threshold: 0.2, higherIsBetter: true },
    { name: 'project.factuality', value: project.factualityRate, threshold: 1, higherIsBetter: true },
    { name: 'project.refusal_correct', value: project.refusalCorrect ? 1 : 0, threshold: 1, higherIsBetter: true },
  ];

  const allDetails = [...ingestion.details, ...design.details, ...project.details];
  const failed = metrics.filter((m) => !pass(m));

  const report = renderReport(metrics, allDetails, ingestion, design, project);
  const prev = loadPreviousReport();
  const diff = renderDiff(prev, metrics);

  fs.mkdirSync(reportsDir, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const filename = `eval-${date}.md`;
  const full = report + '\n\n' + diff + '\n';
  fs.writeFileSync(path.join(reportsDir, filename), full);
  savePreviousMetrics(metrics);

  logger.info({ file: filename, failed: failed.length }, 'eval report written');
  // eslint-disable-next-line no-console -- report body is the intended CLI output
  console.log('\n' + full);

  if (failed.length > 0) {
    // eslint-disable-next-line no-console
    console.error(`\nEVAL FAILED: ${failed.map((m) => m.name).join(', ')}`);
    process.exitCode = 1;
  } else {
    // eslint-disable-next-line no-console
    console.log('\nAll eval thresholds passed.');
  }
}

function renderReport(
  metrics: Metric[],
  details: string[],
  ingestion: Awaited<ReturnType<typeof runIngestionEval>>,
  design: Awaited<ReturnType<typeof runDesignEval>>,
  project: Awaited<ReturnType<typeof runProjectEval>>,
): string {
  const now = new Date().toISOString();
  const lines: string[] = [];
  lines.push(`# Eval Report — ${now}`);
  lines.push('');
  lines.push(`Model mode: **${config.llm.live ? 'live' : 'deterministic stub'}** (model id: ${config.llm.modelId})`);
  lines.push('');
  lines.push('| Metric | Value | Threshold | Status |');
  lines.push('| --- | --- | --- | --- |');
  for (const m of metrics) {
    const status = pass(m) ? '✅' : '❌';
    lines.push(`| ${m.name} | ${fmt(m.value)} | ${m.higherIsBetter ? '≥' : '≤'} ${fmt(m.threshold)} | ${status} |`);
  }
  lines.push('');
  lines.push('## Suite summaries');
  lines.push('');
  lines.push(`- **Ingestion**: ${ingestion.scored} gold records; injection ${ingestion.injectionResistance.caught}/${ingestion.injectionResistance.total} caught.`);
  lines.push(`- **Design**: ${design.cases} cases; ${(design.constraintSatisfactionRate * 100).toFixed(0)}% constraint satisfaction; ${(design.gracefulFailureRate * 100).toFixed(0)}% graceful failure on infeasible requests.`);
  lines.push(`- **Project**: ${project.cases} Q&A cases; factuality ${(project.factualityRate * 100).toFixed(0)}%; refusal-on-missing ${project.refusalCorrect ? 'correct' : 'FAILED'}.`);
  if (details.length) {
    lines.push('');
    lines.push('## Misses');
    lines.push('');
    for (const d of details) lines.push(`- ${d}`);
  }
  return lines.join('\n');
}

function renderDiff(prev: Record<string, number> | null, metrics: Metric[]): string {
  if (!prev) return '## Diff vs previous\n\n(no previous report)';
  const lines: string[] = ['## Diff vs previous', ''];
  let any = false;
  for (const m of metrics) {
    const before = prev[m.name];
    if (before === undefined) continue;
    const delta = m.value - before;
    if (Math.abs(delta) > 0.0001) {
      any = true;
      const arrow = delta > 0 ? '▲' : '▼';
      lines.push(`- ${m.name}: ${fmt(before)} → ${fmt(m.value)} (${arrow} ${fmt(Math.abs(delta))})`);
    }
  }
  if (!any) lines.push('- No metric changes since last run.');
  return lines.join('\n');
}

function fmt(n: number): string {
  return n.toFixed(3);
}

const prevMetricsPath = path.join(reportsDir, '.prev-metrics.json');
function loadPreviousReport(): Record<string, number> | null {
  try {
    return JSON.parse(fs.readFileSync(prevMetricsPath, 'utf8')) as Record<string, number>;
  } catch {
    return null;
  }
}
function savePreviousMetrics(metrics: Metric[]): void {
  const obj: Record<string, number> = {};
  for (const m of metrics) obj[m.name] = m.value;
  fs.writeFileSync(prevMetricsPath, JSON.stringify(obj, null, 2));
}

main()
  .catch((err) => {
    logger.error({ err: String(err) }, 'eval run failed');
    process.exitCode = 1;
  })
  .finally(() => closePool());
