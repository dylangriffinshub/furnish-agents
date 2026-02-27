import crypto from 'node:crypto';
import { CanonicalProductSchema, type CanonicalProduct } from '../lib/schemas.js';

/**
 * Deterministic normalization. Pure, side-effect-free, fully unit-tested.
 * Converts units to cm, currency casing, trims and title-cases names, and
 * computes a stable content hash for idempotency + dedupe.
 */

const INCH_TO_CM = 2.54;
const FOOT_TO_CM = 30.48;
const MM_TO_CM = 0.1;

/** Parse a dimension string like "36 in", "91cm", "3 ft", `28"` into cm. */
export function toCm(raw: unknown): { cm: number | null; unit: string | null } {
  if (raw == null) return { cm: null, unit: null };
  if (typeof raw === 'number') return { cm: round2(raw), unit: 'cm' };
  const s = String(raw).trim().toLowerCase();
  if (!s) return { cm: null, unit: null };

  const m = s.match(/^([\d.]+)\s*(mm|millimeters?|cm|centimeters?|in|inch(?:es)?|"|ft|feet|foot|')?$/);
  if (!m || m[1] === undefined) return { cm: null, unit: null };
  const value = parseFloat(m[1]);
  if (Number.isNaN(value)) return { cm: null, unit: null };
  const unit = m[2] ?? 'cm';

  if (/^(mm|millimeter)/.test(unit)) return { cm: round2(value * MM_TO_CM), unit: 'mm' };
  if (/^(in|inch|")/.test(unit)) return { cm: round2(value * INCH_TO_CM), unit: 'in' };
  if (/^(ft|feet|foot|')/.test(unit)) return { cm: round2(value * FOOT_TO_CM), unit: 'ft' };
  return { cm: round2(value), unit: 'cm' };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Normalize currency to a 3-letter uppercase code, mapping common symbols. */
export function normalizeCurrency(raw: unknown): string {
  if (raw == null) return 'USD';
  const s = String(raw).trim();
  const symbolMap: Record<string, string> = { $: 'USD', '£': 'GBP', '€': 'EUR', '¥': 'JPY' };
  if (symbolMap[s]) return symbolMap[s]!;
  const code = s.toUpperCase().replace(/[\x00-\x1f\x7f]/g, '');
  return code.length === 3 ? code : 'USD';
}

/** Parse a price that may carry a symbol, thousands separators, or currency word. */
export function normalizePrice(raw: unknown): { price: number | null; currency: string | null } {
  if (raw == null) return { price: null, currency: null };
  if (typeof raw === 'number') return { price: round2(raw), currency: null };
  const s = String(raw).trim();
  let currency: string | null = null;
  if (s.includes('$')) currency = 'USD';
  else if (s.includes('£')) currency = 'GBP';
  else if (s.includes('€')) currency = 'EUR';
  const num = parseFloat(s.replace(/[^\d.]/g, ''));
  return { price: Number.isNaN(num) ? null : round2(num), currency };
}

export function titleCase(s: string): string {
  return s
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Strip encoding junk (mojibake, control chars) from a text field. */
export function cleanText(raw: unknown): string {
  if (raw == null) return '';
  return String(raw)
    // Strip ASCII control characters (encoding junk).
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/�/g, '')
    .replace(/Ã©/g, 'é')
    .replace(/Ã¨/g, 'è')
    .replace(/â€™/g, "'")
    .trim();
}

/** Content hash for idempotency: stable across field ordering. */
export function contentHash(p: Pick<CanonicalProduct, 'name' | 'brand' | 'category' | 'price'>): string {
  const canonical = JSON.stringify({
    name: p.name.toLowerCase().trim(),
    brand: (p.brand ?? '').toLowerCase().trim(),
    category: p.category,
    price: p.price,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/**
 * Normalize a raw extraction object (loosely typed LLM output) into the
 * canonical shape. Returns the normalized object even if some fields are null;
 * validation is a separate step.
 */
export function normalizeExtraction(raw: Record<string, unknown>): CanonicalProduct {
  const width = toCm(raw.width_cm ?? raw.width);
  const depth = toCm(raw.depth_cm ?? raw.depth);
  const height = toCm(raw.height_cm ?? raw.height);
  const priceInfo = normalizePrice(raw.price);

  const originalUnit = width.unit ?? depth.unit ?? height.unit ?? null;

  const candidate: Record<string, unknown> = {
    name: titleCase(cleanText(raw.name)),
    brand: raw.brand != null ? titleCase(cleanText(raw.brand)) : null,
    category: String(raw.category ?? '').toLowerCase().trim(),
    width_cm: width.cm,
    depth_cm: depth.cm,
    height_cm: height.cm,
    original_unit: originalUnit,
    materials: toStringArray(raw.materials),
    finishes: toStringArray(raw.finishes),
    price: priceInfo.price ?? 0,
    currency: normalizeCurrency(raw.currency ?? priceInfo.currency),
    lead_time_days: toIntOrNull(raw.lead_time_days ?? raw.lead_time),
    stock_status: normalizeStock(raw.stock_status ?? raw.stock),
    images: toStringArray(raw.images),
    style_descriptor: raw.style_descriptor != null ? cleanText(raw.style_descriptor) : null,
  };

  // Validate leniently — coerce defaults; if category invalid, keep raw for the
  // validator to flag.
  const parsed = CanonicalProductSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  // Fall back: return the candidate cast; validation step will produce issues.
  return candidate as unknown as CanonicalProduct;
}

function toStringArray(raw: unknown): string[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.map((x) => cleanText(x)).filter(Boolean);
  if (typeof raw === 'string')
    return raw
      .split(/[,;/|]/)
      .map((x) => cleanText(x))
      .filter(Boolean);
  return [];
}

function toIntOrNull(raw: unknown): number | null {
  if (raw == null) return null;
  const n = parseInt(String(raw).replace(/[^\d]/g, ''), 10);
  return Number.isNaN(n) ? null : n;
}

function normalizeStock(raw: unknown): CanonicalProduct['stock_status'] {
  const s = String(raw ?? '').toLowerCase();
  if (/in.?stock|available|yes/.test(s)) return 'in_stock';
  if (/out.?of.?stock|unavailable|no/.test(s)) return 'out_of_stock';
  if (/made.?to.?order|custom|order/.test(s)) return 'made_to_order';
  return 'unknown';
}
