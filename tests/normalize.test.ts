import { describe, it, expect } from 'vitest';
import {
  toCm,
  normalizeCurrency,
  normalizePrice,
  titleCase,
  cleanText,
  contentHash,
  normalizeExtraction,
} from '../src/ingestion/normalize.js';

describe('unit normalization', () => {
  it('converts inches to cm', () => {
    expect(toCm('36 in').cm).toBeCloseTo(91.44, 2);
    expect(toCm('36 in').unit).toBe('in');
  });
  it('handles inch double-quote and feet', () => {
    expect(toCm('28"').cm).toBeCloseTo(71.12, 2);
    expect(toCm('3 ft').cm).toBeCloseTo(91.44, 2);
  });
  it('passes cm through and defaults bare numbers to cm', () => {
    expect(toCm('91cm').cm).toBe(91);
    expect(toCm(120).cm).toBe(120);
  });
  it('converts mm', () => {
    expect(toCm('910 mm').cm).toBeCloseTo(91, 2);
  });
  it('returns null for junk', () => {
    expect(toCm('n/a').cm).toBeNull();
    expect(toCm('').cm).toBeNull();
    expect(toCm(null).cm).toBeNull();
  });
});

describe('currency normalization', () => {
  it('maps symbols to codes', () => {
    expect(normalizeCurrency('$')).toBe('USD');
    expect(normalizeCurrency('£')).toBe('GBP');
    expect(normalizeCurrency('€')).toBe('EUR');
  });
  it('uppercases codes and defaults to USD', () => {
    expect(normalizeCurrency('usd')).toBe('USD');
    expect(normalizeCurrency('')).toBe('USD');
    expect(normalizeCurrency('gbp')).toBe('GBP');
  });
});

describe('price normalization', () => {
  it('strips thousands separators and symbols', () => {
    expect(normalizePrice('$1,899.00')).toEqual({ price: 1899, currency: 'USD' });
    expect(normalizePrice('£780')).toEqual({ price: 780, currency: 'GBP' });
  });
  it('handles bare numbers', () => {
    expect(normalizePrice(649).price).toBe(649);
  });
});

describe('text cleaning', () => {
  it('fixes common mojibake', () => {
    expect(cleanText('CafÃ© Bistro')).toBe('Café Bistro');
  });
  it('title-cases and collapses whitespace', () => {
    expect(titleCase('  aalto   sofa ')).toBe('Aalto Sofa');
  });
});

describe('content hash', () => {
  it('is stable regardless of key order and case', () => {
    const a = contentHash({ name: 'Aalto Sofa', brand: 'Nordic', category: 'sofa', price: 100 });
    const b = contentHash({ name: 'aalto sofa', brand: 'nordic', category: 'sofa', price: 100 });
    expect(a).toBe(b);
  });
  it('differs on price', () => {
    const a = contentHash({ name: 'x', brand: 'y', category: 'sofa', price: 100 });
    const b = contentHash({ name: 'x', brand: 'y', category: 'sofa', price: 200 });
    expect(a).not.toBe(b);
  });
});

describe('full extraction normalization', () => {
  it('normalizes a messy record end to end', () => {
    const out = normalizeExtraction({
      name: '  aalto 2-seat sofa ',
      brand: 'nordic house',
      category: 'sofa',
      width: '71 in',
      depth: '35 in',
      height: '32 in',
      materials: 'boucle/oak',
      price: '$1,899.00',
      lead_time: '',
      stock: 'Yes',
    });
    expect(out.name).toBe('Aalto 2-Seat Sofa');
    expect(out.width_cm).toBeCloseTo(180.34, 1);
    expect(out.original_unit).toBe('in');
    expect(out.price).toBe(1899);
    expect(out.materials).toEqual(['boucle', 'oak']);
    expect(out.stock_status).toBe('in_stock');
    expect(out.lead_time_days).toBeNull();
  });
});
