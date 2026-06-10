import { describe, it, expect } from 'vitest';
import { validateProduct, computeConfidence } from '../src/ingestion/validate.js';
import type { CanonicalProduct } from '../src/lib/schemas.js';

function base(overrides: Partial<CanonicalProduct> = {}): CanonicalProduct {
  return {
    name: 'Test Sofa',
    brand: 'Brand',
    category: 'sofa',
    width_cm: 200,
    depth_cm: 90,
    height_cm: 82,
    original_unit: 'cm',
    materials: ['boucle'],
    finishes: [],
    price: 1200,
    currency: 'USD',
    lead_time_days: 30,
    stock_status: 'in_stock',
    images: [],
    style_descriptor: 'warm minimalist',
    ...overrides,
  };
}

describe('deterministic validation', () => {
  it('passes a well-formed product', () => {
    const r = validateProduct(base());
    expect(r.ok).toBe(true);
    expect(r.issues.filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('fails a sofa 4cm deep (cross-field sanity)', () => {
    const r = validateProduct(base({ depth_cm: 4 }));
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.field === 'depth_cm' && i.severity === 'error')).toBe(true);
  });

  it('fails a table with impossible depth', () => {
    const r = validateProduct(base({ category: 'table', depth_cm: 4, width_cm: 120, height_cm: 40 }));
    expect(r.ok).toBe(false);
  });

  it('errors on non-positive price', () => {
    const r = validateProduct(base({ price: 0 }));
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.field === 'price' && i.severity === 'error')).toBe(true);
  });

  it('warns on missing lead time', () => {
    const r = validateProduct(base({ lead_time_days: null }));
    expect(r.ok).toBe(true);
    expect(r.issues.some((i) => i.field === 'lead_time_days' && i.severity === 'warning')).toBe(true);
  });

  it('rejects an invalid category via schema', () => {
    const r = validateProduct({ ...base(), category: 'spaceship' } as unknown);
    expect(r.ok).toBe(false);
  });
});

describe('confidence computation', () => {
  it('gives high confidence to a clean product', () => {
    const p = base();
    const { min } = computeConfidence(p, validateProduct(p).issues);
    expect(min).toBeGreaterThanOrEqual(0.6);
  });

  it('drives confidence to zero when a field is missing', () => {
    const p = base({ lead_time_days: null });
    const r = validateProduct(p);
    const { confidence } = computeConfidence(p, r.issues);
    expect(confidence.lead_time_days).toBe(0);
  });

  it('drives confidence low when a field has an error', () => {
    const p = base({ depth_cm: 4 });
    const r = validateProduct(p);
    const { confidence } = computeConfidence(p, r.issues);
    expect(confidence.depth_cm).toBeLessThan(0.5);
  });
});
