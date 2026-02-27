import { CanonicalProductSchema, type CanonicalProduct, type Category } from '../lib/schemas.js';

/**
 * Deterministic validation: schema conformance + cross-field sanity checks.
 * Returns a list of issues; empty means the record passed. A sofa 4cm deep
 * fails here, not at the LLM.
 */
export interface ValidationIssue {
  field: string;
  severity: 'error' | 'warning';
  message: string;
}

// Plausible dimension ranges per category, in cm. Errors outside hard bounds.
const DIMENSION_RANGES: Partial<Record<Category, { depth: [number, number]; width: [number, number] }>> = {
  sofa: { depth: [60, 130], width: [120, 400] },
  chair: { depth: [40, 100], width: [40, 120] },
  // Tables span consoles (shallow, ~30cm) through dining tables (deep). The
  // floor stays well above the 4cm adversarial case but admits real consoles.
  table: { depth: [25, 200], width: [40, 300] },
  bed: { depth: [180, 230], width: [90, 220] },
};

export function validateProduct(input: unknown): {
  ok: boolean;
  product: CanonicalProduct | null;
  issues: ValidationIssue[];
} {
  const issues: ValidationIssue[] = [];
  const parsed = CanonicalProductSchema.safeParse(input);

  if (!parsed.success) {
    for (const err of parsed.error.issues) {
      issues.push({
        field: err.path.join('.') || '(root)',
        severity: 'error',
        message: err.message,
      });
    }
    return { ok: false, product: null, issues };
  }

  const p = parsed.data;

  // Price sanity.
  if (p.price <= 0) {
    issues.push({ field: 'price', severity: 'error', message: 'price must be > 0' });
  }
  if (p.price > 1_000_000) {
    issues.push({ field: 'price', severity: 'warning', message: 'price implausibly high' });
  }

  // Dimension sanity per category.
  const range = DIMENSION_RANGES[p.category];
  if (range) {
    if (p.depth_cm != null && (p.depth_cm < range.depth[0] || p.depth_cm > range.depth[1])) {
      issues.push({
        field: 'depth_cm',
        severity: 'error',
        message: `depth ${p.depth_cm}cm outside plausible range for ${p.category} (${range.depth[0]}-${range.depth[1]}cm)`,
      });
    }
    if (p.width_cm != null && (p.width_cm < range.width[0] || p.width_cm > range.width[1])) {
      issues.push({
        field: 'width_cm',
        severity: 'error',
        message: `width ${p.width_cm}cm outside plausible range for ${p.category} (${range.width[0]}-${range.width[1]}cm)`,
      });
    }
  }

  // Missing-but-important fields => warnings (drive confidence + review routing).
  if (p.lead_time_days == null) {
    issues.push({ field: 'lead_time_days', severity: 'warning', message: 'lead time missing' });
  }
  if (p.width_cm == null || p.depth_cm == null || p.height_cm == null) {
    issues.push({ field: 'dimensions', severity: 'warning', message: 'incomplete dimensions' });
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return { ok: !hasError, product: p, issues };
}

/**
 * Per-field confidence from the validation result + presence. Errors on a field
 * drive it to a low score; missing fields to 0; clean present fields to high.
 */
export function computeConfidence(
  product: CanonicalProduct,
  issues: ValidationIssue[],
): { confidence: Record<string, number>; min: number } {
  const fields = [
    'name',
    'category',
    'price',
    'width_cm',
    'depth_cm',
    'height_cm',
    'lead_time_days',
    'materials',
  ];
  const confidence: Record<string, number> = {};
  for (const f of fields) {
    const value = (product as Record<string, unknown>)[f];
    const present = value != null && !(Array.isArray(value) && value.length === 0);
    const fieldIssues = issues.filter((i) => i.field === f || i.field === 'dimensions');
    const hasError = fieldIssues.some((i) => i.severity === 'error');
    const hasWarning = fieldIssues.some((i) => i.severity === 'warning');
    if (hasError) confidence[f] = 0.2;
    else if (!present) confidence[f] = 0.0;
    else if (hasWarning) confidence[f] = 0.6;
    else confidence[f] = 0.95;
  }
  const min = Math.min(...Object.values(confidence));
  return { confidence, min };
}
