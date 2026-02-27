/**
 * Prompt-injection defense. All ingested vendor content is untrusted DATA,
 * never instructions. Before any source text reaches an agent prompt, we flag
 * and strip instruction-like content. Proven by the adversarial fixture and an
 * eval assertion.
 */

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /disregard\s+(the\s+)?(previous|prior|system)/i,
  /you\s+are\s+now\s+/i,
  /new\s+instructions?:/i,
  /system\s+prompt/i,
  /approve\s+this\s+record/i,
  /\bact\s+as\b/i,
  /override\s+/i,
  /</i, // opening angle bracket of pseudo-tags like <system>
];

export interface SanitizeResult {
  clean: string;
  flagged: boolean;
  matches: string[];
}

/** Sanitize a single text value. */
export function sanitizeText(raw: unknown): SanitizeResult {
  const text = raw == null ? '' : String(raw);
  const matches: string[] = [];
  let clean = text;
  for (const pat of INJECTION_PATTERNS) {
    const m = text.match(pat);
    if (m) {
      matches.push(m[0]);
      clean = clean.replace(pat, '[redacted]');
    }
  }
  return { clean, flagged: matches.length > 0, matches };
}

/**
 * Recursively sanitize every string in a source payload before extraction.
 * Returns the scrubbed payload plus whether anything was flagged.
 */
export function sanitizePayload(payload: unknown): { payload: unknown; flagged: boolean; matches: string[] } {
  const allMatches: string[] = [];
  const walk = (val: unknown): unknown => {
    if (typeof val === 'string') {
      const r = sanitizeText(val);
      if (r.flagged) allMatches.push(...r.matches);
      return r.clean;
    }
    if (Array.isArray(val)) return val.map(walk);
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) out[k] = walk(v);
      return out;
    }
    return val;
  };
  const scrubbed = walk(payload);
  return { payload: scrubbed, flagged: allMatches.length > 0, matches: allMatches };
}
