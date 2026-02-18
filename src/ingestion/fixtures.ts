import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Fixture connector: parses the fixture files under /fixtures into raw source
 * records. This is the TEST/EVAL ingestion path. Production connectors
 * (S3 drop, HTTP pull, manual upload) share the same output shape:
 * { sourceId, format, raw } — so the pipeline downstream is identical.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(here, '..', '..', 'fixtures');

export interface RawSourceRecord {
  sourceId: string;
  format: 'csv' | 'json' | 'html' | 'pdf';
  raw: Record<string, unknown>;
}

/** Parse a delimited CSV supporting both ',' and ';' with quoted fields. */
export function parseDelimited(text: string, delimiter: string): Record<string, string>[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length === 0) return [];
  const header = splitLine(lines[0]!, delimiter);
  const rows: Record<string, string>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitLine(lines[i]!, delimiter);
    const row: Record<string, string> = {};
    header.forEach((h, idx) => {
      row[h.trim()] = (cells[idx] ?? '').trim();
    });
    rows.push(row);
  }
  return rows;
}

function splitLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    // A double-quote only acts as a CSV quote at a field boundary (start of a
    // field, or the char that closes an open quote). This lets inch marks like
    // 28" inside an unquoted field survive as data instead of toggling state.
    if (c === '"' && (cur === '' || inQuotes)) {
      inQuotes = !inQuotes;
    } else if (c === delimiter && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

/** Extract labeled fields from a simple product HTML snapshot. */
export function parseHtml(html: string): Record<string, unknown> {
  const pick = (re: RegExp): string | null => {
    const m = html.match(re);
    return m && m[1] ? m[1].trim() : null;
  };
  const listItems = (block: string | null): string[] => {
    if (!block) return [];
    return [...block.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => m[1]!.trim());
  };
  const materialsBlock = pick(/<ul class="materials">([\s\S]*?)<\/ul>/);
  return {
    name: pick(/class="product-title">([^<]+)</),
    brand: pick(/class="brand">([^<]+)</),
    category: inferCategoryFromTitle(pick(/<title>([^<]+)</) ?? ''),
    width: pick(/data-field="width">([^<]+)</),
    depth: pick(/data-field="depth">([^<]+)</),
    height: pick(/data-field="height">([^<]+)</),
    price: pick(/class="price">([^<]+)</),
    materials: listItems(materialsBlock),
    lead_time: pick(/class="lead">([^<]+)</),
    style_descriptor: pick(/class="desc">([\s\S]*?)</),
  };
}

/** Extract fields from a spec-sheet text block (the "PDF" path). */
export function parseSpecSheet(text: string): Record<string, unknown> {
  const field = (label: string): string | null => {
    const re = new RegExp(`${label}:?\\s*(.+)`, 'i');
    const m = text.match(re);
    return m && m[1] ? m[1].trim() : null;
  };
  const dims = field('Dimensions(?: \\(W x D x H\\))?') ?? '';
  const dm = dims.match(/([\d.]+)\s*x\s*([\d.]+)\s*x\s*([\d.]+)\s*(cm|in|mm)?/i);
  const unit = dm?.[4] ?? 'cm';
  return {
    name: (field('SPEC SHEET —') ?? field('Brand') ?? '').replace(/^—\s*/, ''),
    brand: field('Brand'),
    category: field('Category'),
    width: dm ? `${dm[1]}${unit}` : null,
    depth: dm ? `${dm[2]}${unit}` : null,
    height: dm ? `${dm[3]}${unit}` : null,
    materials: (field('Materials') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    price: field('List Price'),
    lead_time: field('Lead Time'),
    style_descriptor: field('Style'),
  };
}

function inferCategoryFromTitle(title: string): string {
  const t = title.toLowerCase();
  if (/sofa|sectional/.test(t)) return 'sofa';
  if (/chair|ottoman/.test(t)) return t.includes('ottoman') ? 'decor' : 'chair';
  if (/table|console|desk/.test(t)) return 'table';
  if (/lamp|pendant|light/.test(t)) return 'lighting';
  if (/rug/.test(t)) return 'rug';
  return 'decor';
}

/** Load all fixtures as raw source records grouped by their intended vendor. */
export function loadFixtureRecords(): RawSourceRecord[] {
  const records: RawSourceRecord[] = [];

  // Clean CSV
  const cleanCsv = fs.readFileSync(path.join(fixturesDir, 'clean_feed.csv'), 'utf8');
  parseDelimited(cleanCsv, ',').forEach((row, i) => {
    records.push({ sourceId: `clean_csv_${i}`, format: 'csv', raw: row });
  });

  // Messy CSV (semicolon-delimited, header aliases)
  const messyCsv = fs.readFileSync(path.join(fixturesDir, 'messy_feed.csv'), 'utf8');
  parseDelimited(messyCsv, ';').forEach((row, i) => {
    records.push({
      sourceId: `messy_csv_${i}`,
      format: 'csv',
      raw: aliasMessyHeaders(row),
    });
  });

  // JSON API dump
  const apiJson = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'api_dump.json'), 'utf8')) as {
    products: Record<string, unknown>[];
  };
  apiJson.products.forEach((p, i) => {
    const dims = (p.dimensions ?? {}) as Record<string, unknown>;
    const price = (p.price ?? {}) as Record<string, unknown>;
    records.push({
      sourceId: `api_json_${i}`,
      format: 'json',
      raw: {
        name: p.title,
        brand: p.brand,
        category: p.cat,
        width: dims.w,
        depth: dims.d,
        height: dims.h,
        materials: p.materials,
        price: price.amount,
        currency: price.currency,
        lead_time: p.leadTimeDays,
        stock: p.inventory,
        style_descriptor: p.style,
      },
    });
  });

  // HTML snapshots
  const htmlDir = path.join(fixturesDir, 'html');
  for (const f of fs.readdirSync(htmlDir).filter((f) => f.endsWith('.html')).sort()) {
    const html = fs.readFileSync(path.join(htmlDir, f), 'utf8');
    records.push({ sourceId: `html_${f}`, format: 'html', raw: parseHtml(html) });
  }

  // PDF spec sheets (stored as extracted text)
  const pdfDir = path.join(fixturesDir, 'pdf');
  for (const f of fs.readdirSync(pdfDir).filter((f) => f.endsWith('.txt')).sort()) {
    const text = fs.readFileSync(path.join(pdfDir, f), 'utf8');
    records.push({ sourceId: `pdf_${f}`, format: 'pdf', raw: parseSpecSheet(text) });
  }

  return records;
}

function aliasMessyHeaders(row: Record<string, string>): Record<string, unknown> {
  return {
    name: row['Product Name'],
    brand: row['Maker'],
    category: row['type'],
    width: row['W'],
    depth: row['D'],
    height: row['H'],
    materials: row['matls'],
    price: row['cost'],
    lead_time: row['lead'],
    stock: row['avail'],
  };
}
