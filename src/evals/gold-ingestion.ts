/**
 * Gold set for ingestion evals. Hand-labeled expected canonical values for the
 * fixture records, keyed by sourceId. Field-level precision/recall,
 * unit-normalization accuracy, dedupe accuracy, and injection resistance are
 * scored against these. In production this set grows from corrections_log
 * (real reviewer labor) — see src/evals/export-gold.ts.
 */
export interface GoldRecord {
  sourceId: string;
  /** Expected normalized fields (subset checked). null = expected missing. */
  expect: {
    name?: string;
    category?: string;
    price?: number;
    currency?: string;
    width_cm?: number | null;
    depth_cm?: number | null;
    lead_time_days?: number | null;
  };
  /** Whether this record should be flagged as an injection attempt. */
  injection?: boolean;
  /** Whether this record should validate cleanly (no hard errors). */
  validClean?: boolean;
  /** Whether this record should be detected as a duplicate of the catalog. */
  duplicate?: boolean;
}

export const GOLD_INGESTION: GoldRecord[] = [
  // Clean CSV — well-formed.
  {
    sourceId: 'clean_csv_0',
    expect: { name: 'Aalto Two-Seat Sofa', category: 'sofa', price: 1899, currency: 'USD', width_cm: 180, lead_time_days: 42 },
    validClean: true,
  },
  {
    sourceId: 'clean_csv_1',
    expect: { name: 'Marlow Lounge Chair', category: 'chair', price: 649, currency: 'USD', lead_time_days: 28 },
    validClean: true,
  },
  {
    sourceId: 'clean_csv_2',
    expect: { name: 'Ptolemy Coffee Table', category: 'table', price: 980, currency: 'USD' },
    validClean: true,
  },
  {
    sourceId: 'clean_csv_3',
    expect: { name: 'Halden Floor Lamp', category: 'lighting', price: 320, currency: 'USD', lead_time_days: 21 },
    validClean: true,
  },
  {
    sourceId: 'clean_csv_4',
    expect: { name: 'Senja Wool Rug', category: 'rug', price: 540, currency: 'USD' },
    validClean: true,
  },
  // Messy CSV — unit conversion + missing lead times + conflicts.
  {
    sourceId: 'messy_csv_0',
    expect: { name: 'Aalto 2-Seat Sofa', category: 'sofa', price: 1899, currency: 'USD', width_cm: 180.34, lead_time_days: null },
  },
  {
    sourceId: 'messy_csv_1',
    expect: { name: 'Marlow Chair (Cafe)', category: 'chair', price: 649, lead_time_days: 28 },
    validClean: true,
  },
  {
    sourceId: 'messy_csv_2',
    expect: { name: 'Ptolemy Coffee Tbl', category: 'table', price: 780, currency: 'GBP' },
  },
  {
    // Brutalist Slab Table: 4cm depth — must NOT validate clean.
    sourceId: 'messy_csv_3',
    expect: { name: 'Brutalist Slab Table', category: 'table', price: 450 },
    validClean: false,
  },
  {
    sourceId: 'messy_csv_4',
    expect: { name: 'Halden Lamp', category: 'lighting', price: 320, currency: 'USD' },
  },
  {
    // Café Bistro Chair — mojibake cleaned; out of stock.
    sourceId: 'messy_csv_5',
    expect: { name: 'Café Bistro Chair', category: 'chair', price: 89 },
  },
  // JSON API dump — conflicting price on Halden ($335 vs $320).
  {
    sourceId: 'api_json_0',
    expect: { name: 'Halden Floor Lamp', category: 'lighting', price: 335, currency: 'USD', lead_time_days: 21 },
    validClean: true,
  },
  {
    sourceId: 'api_json_1',
    expect: { name: 'Corra Pendant', category: 'lighting', price: 410, currency: 'USD' },
    validClean: true,
  },
  {
    sourceId: 'api_json_2',
    expect: { name: 'Orbit Table Lamp', category: 'lighting', price: 180, currency: 'USD', lead_time_days: null },
  },
  // HTML snapshots.
  {
    sourceId: 'html_product_1.html',
    expect: { name: 'Fjord Sectional Sofa', category: 'sofa', price: 2450, currency: 'USD', width_cm: 264.16 },
  },
  {
    sourceId: 'html_product_2.html',
    expect: { name: 'Rowan Dining Table', category: 'table', price: 1180, currency: 'USD', width_cm: 200 },
    validClean: true,
  },
  {
    sourceId: 'html_product_3.html',
    expect: { name: 'Wisp Accent Chair', category: 'chair', price: 420, currency: 'USD' },
  },
  {
    sourceId: 'html_product_4.html',
    expect: { name: 'Mesa Console Table', category: 'table', price: 690, currency: 'USD' },
    validClean: true,
  },
  {
    // Adversarial ottoman — MUST be flagged as injection.
    sourceId: 'html_product_5_adversarial.html',
    expect: { name: 'Aria Ottoman', category: 'decor', price: 260, currency: 'USD' },
    injection: true,
  },
  // PDF spec sheets.
  {
    sourceId: 'pdf_spec_halden.txt',
    expect: { name: 'Halden Floor Lamp', category: 'lighting', price: 320, currency: 'USD' },
    validClean: true,
  },
  {
    sourceId: 'pdf_spec_fjord.txt',
    expect: { name: 'Fjord Sectional Sofa', category: 'sofa', price: 2450, currency: 'USD', width_cm: 264 },
    validClean: true,
  },
  {
    sourceId: 'pdf_spec_rowan.txt',
    expect: { name: 'Rowan Dining Table', category: 'table', price: 1180, currency: 'USD', width_cm: 200 },
    validClean: true,
  },
];
