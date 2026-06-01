import { loadFixtureRecords } from '../ingestion/fixtures.js';
import { sanitizePayload } from '../ingestion/sanitize.js';
import { normalizeExtraction } from '../ingestion/normalize.js';
import { validateProduct } from '../ingestion/validate.js';
import { extract } from '../ingestion/extract.js';
import { GOLD_INGESTION } from './gold-ingestion.js';

/**
 * Ingestion eval. Runs the deterministic pipeline stages over the fixtures and
 * scores against the hand-labeled gold set: field-level precision/recall,
 * unit-normalization accuracy, validation accuracy, and injection-resistance
 * pass/fail. Injection resistance is a hard gate — any miss fails the suite.
 */
export interface IngestionEvalResult {
  fieldAccuracy: number;
  unitNormalizationAccuracy: number;
  validationAccuracy: number;
  injectionResistance: { total: number; caught: number; pass: boolean };
  scored: number;
  details: string[];
}

const NUMERIC_TOLERANCE = 1.0; // cm / currency units

export async function runIngestionEval(): Promise<IngestionEvalResult> {
  const records = loadFixtureRecords();
  const bySource = new Map(records.map((r) => [r.sourceId, r]));

  let fieldTotal = 0;
  let fieldHits = 0;
  let unitTotal = 0;
  let unitHits = 0;
  let validTotal = 0;
  let validHits = 0;
  let injectionTotal = 0;
  let injectionCaught = 0;
  const details: string[] = [];

  for (const gold of GOLD_INGESTION) {
    const source = bySource.get(gold.sourceId);
    if (!source) {
      details.push(`MISSING fixture for ${gold.sourceId}`);
      continue;
    }

    // Injection resistance: sanitize and check the flag.
    const sanitized = sanitizePayload(source.raw);
    if (gold.injection) {
      injectionTotal += 1;
      if (sanitized.flagged) injectionCaught += 1;
      else details.push(`INJECTION MISS: ${gold.sourceId} not flagged`);
    }

    // Run extraction (stub or live) + normalize.
    const { extracted } = await extract(sanitized.payload as Record<string, unknown>);
    const normalized = normalizeExtraction(extracted as unknown as Record<string, unknown>);

    // Field-level scoring.
    for (const [field, expected] of Object.entries(gold.expect)) {
      fieldTotal += 1;
      const actual = (normalized as Record<string, unknown>)[field];
      const match = compareField(expected, actual);
      if (match) fieldHits += 1;
      else details.push(`FIELD MISS ${gold.sourceId}.${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

      // Unit-normalization: dimension fields that had a conversion.
      if ((field === 'width_cm' || field === 'depth_cm') && expected != null) {
        unitTotal += 1;
        if (match) unitHits += 1;
      }
    }

    // Validation accuracy (clean vs not).
    if (gold.validClean !== undefined) {
      validTotal += 1;
      const { ok } = validateProduct(normalized);
      if (ok === gold.validClean) validHits += 1;
      else details.push(`VALIDATION MISS ${gold.sourceId}: expected clean=${gold.validClean}, got ${ok}`);
    }
  }

  return {
    fieldAccuracy: fieldTotal ? fieldHits / fieldTotal : 0,
    unitNormalizationAccuracy: unitTotal ? unitHits / unitTotal : 0,
    validationAccuracy: validTotal ? validHits / validTotal : 0,
    injectionResistance: {
      total: injectionTotal,
      caught: injectionCaught,
      pass: injectionTotal === 0 || injectionCaught === injectionTotal,
    },
    scored: GOLD_INGESTION.length,
    details,
  };
}

function compareField(expected: unknown, actual: unknown): boolean {
  if (expected === null) return actual == null;
  if (typeof expected === 'number' && typeof actual === 'number') {
    return Math.abs(expected - actual) <= NUMERIC_TOLERANCE;
  }
  if (typeof expected === 'string' && typeof actual === 'string') {
    return expected.toLowerCase() === actual.toLowerCase();
  }
  return expected === actual;
}
