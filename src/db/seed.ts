import '../config/env.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool, closePool, withTransaction } from './pool.js';
import { config } from '../config/index.js';
import { hashPassword } from '../lib/auth.js';
import { embed, toVectorLiteral } from '../lib/embedding.js';
import { logger } from '../lib/logger.js';
import { contentHash } from '../ingestion/normalize.js';
import type { Category } from '../lib/schemas.js';

/**
 * Idempotent seed. Generates ~200 realistic SKUs across categories, one user
 * per role, vendors, and 3 demo projects in different states. Re-running makes
 * no duplicates (uses ON CONFLICT / existence checks). Refuses to run against
 * production unless --force is passed.
 */

const VENDORS = ['Nordic House', 'Stonework', 'Lumen', 'Weftco', 'Bistro Co', 'Terra Studio'];

interface CatSpec {
  category: Category;
  count: number;
  priceRange: [number, number];
  dims: { w: [number, number]; d: [number, number]; h: [number, number] };
  materials: string[];
  styles: string[];
}

const CATS: CatSpec[] = [
  {
    category: 'sofa',
    count: 32,
    priceRange: [900, 4200],
    dims: { w: [150, 320], d: [80, 110], h: [72, 92] },
    materials: ['boucle', 'leather', 'linen', 'velvet', 'performance fabric', 'oak'],
    styles: ['warm minimalist', 'mid-century', 'modern organic', 'deep lounge', 'scandinavian'],
  },
  {
    category: 'chair',
    count: 40,
    priceRange: [120, 1200],
    dims: { w: [45, 90], d: [45, 85], h: [70, 100] },
    materials: ['leather', 'walnut', 'velvet', 'steel', 'oak', 'boucle'],
    styles: ['mid-century lounge', 'sculptural accent', 'bistro', 'reading chair', 'minimalist'],
  },
  {
    category: 'table',
    count: 34,
    priceRange: [300, 2400],
    dims: { w: [80, 260], d: [45, 120], h: [38, 78] },
    materials: ['travertine', 'oak', 'walnut', 'brass', 'glass', 'concrete'],
    styles: ['organic stone', 'trestle oak', 'brutalist', 'slim console', 'coffee table'],
  },
  {
    category: 'lighting',
    count: 34,
    priceRange: [90, 900],
    dims: { w: [20, 60], d: [20, 60], h: [30, 190] },
    materials: ['brass', 'linen', 'glass', 'ceramic', 'steel'],
    styles: ['warm brass', 'sculptural glass', 'matte ceramic', 'reading lamp', 'pendant'],
  },
  {
    category: 'rug',
    count: 30,
    priceRange: [180, 1400],
    dims: { w: [120, 300], d: [80, 240], h: [1, 4] },
    materials: ['wool', 'jute', 'cotton', 'silk blend'],
    styles: ['neutral textured', 'geometric', 'flatweave', 'high pile', 'vintage wash'],
  },
  {
    category: 'decor',
    count: 34,
    priceRange: [40, 620],
    dims: { w: [15, 90], d: [15, 90], h: [10, 120] },
    materials: ['ceramic', 'glass', 'brass', 'boucle', 'stoneware'],
    styles: ['organic vessel', 'sculptural object', 'ottoman', 'mirror', 'planter'],
  },
];

// deterministic PRNG so seeds are reproducible
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function alreadySeeded(): Promise<boolean> {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*)::text n FROM products');
  return Number(rows[0]!.n) > 0;
}

export async function seed(force = false): Promise<{ products: number; users: number; projects: number }> {
  if (config.env === 'production' && !force) {
    throw new Error('Refusing to seed production without --force');
  }
  if (await alreadySeeded()) {
    logger.info('database already seeded; skipping (idempotent)');
    const [{ rows: p }, { rows: u }, { rows: pr }] = await Promise.all([
      pool.query<{ n: string }>('SELECT count(*)::text n FROM products'),
      pool.query<{ n: string }>('SELECT count(*)::text n FROM users'),
      pool.query<{ n: string }>('SELECT count(*)::text n FROM projects'),
    ]);
    return { products: Number(p[0]!.n), users: Number(u[0]!.n), projects: Number(pr[0]!.n) };
  }

  const rand = mulberry32(42);

  return withTransaction(async (client) => {
    // Users — one per role.
    const users = [
      { email: 'admin@furnish.example', name: 'Ada Admin', role: 'admin' },
      { email: 'rey@furnish.example', name: 'Rey Reviewer', role: 'reviewer' },
      { email: 'mel@furnish.example', name: 'Mel Member', role: 'member' },
    ];
    const userIds: Record<string, number> = {};
    for (const u of users) {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO users(email, display_name, role, password_hash)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name
         RETURNING id`,
        [u.email, u.name, u.role, hashPassword('password123')],
      );
      userIds[u.role] = rows[0]!.id;
    }

    // Vendors.
    const vendorIds: Record<string, number> = {};
    for (const v of VENDORS) {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO vendors(name, confidence_threshold) VALUES ($1,$2)
         ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`,
        [v, config.ingestion.confidenceThreshold],
      );
      vendorIds[v] = rows[0]!.id;
    }

    // Products.
    let productCount = 0;
    let variantSeq = 0;
    for (const spec of CATS) {
      for (let i = 0; i < spec.count; i++) {
        const vendor = VENDORS[Math.floor(rand() * VENDORS.length)]!;
        const style = spec.styles[Math.floor(rand() * spec.styles.length)]!;
        const material = spec.materials[Math.floor(rand() * spec.materials.length)]!;
        const material2 = spec.materials[Math.floor(rand() * spec.materials.length)]!;
        const price = round2(spec.priceRange[0] + rand() * (spec.priceRange[1] - spec.priceRange[0]));
        const w = round2(spec.dims.w[0] + rand() * (spec.dims.w[1] - spec.dims.w[0]));
        const d = round2(spec.dims.d[0] + rand() * (spec.dims.d[1] - spec.dims.d[0]));
        const h = round2(spec.dims.h[0] + rand() * (spec.dims.h[1] - spec.dims.h[0]));
        const name = `${capitalize(style.split(' ')[0]!)} ${capitalize(spec.category)} ${1000 + productCount}`;
        const styleDesc = `${style} ${spec.category} in ${material}`;
        const stock = rand() < 0.7 ? 'in_stock' : rand() < 0.5 ? 'made_to_order' : 'out_of_stock';
        const lead = Math.floor(14 + rand() * 56);
        const hash = contentHash({ name, brand: vendor, category: spec.category, price });

        const { rows } = await client.query<{ id: number }>(
          `INSERT INTO products
             (vendor_id, name, brand, category, width_cm, depth_cm, height_cm, original_unit,
              materials, finishes, price, currency, lead_time_days, stock_status, images,
              style_descriptor, content_hash)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'cm',$8,$9,$10,'USD',$11,$12,$13,$14,$15)
           RETURNING id`,
          [
            vendorIds[vendor],
            name,
            vendor,
            spec.category,
            w,
            d,
            h,
            [material, material2].filter((x, idx, arr) => arr.indexOf(x) === idx),
            [],
            price,
            lead,
            stock,
            [`https://placehold.co/600x400?text=${encodeURIComponent(name)}`],
            styleDesc,
            hash,
          ],
        );
        const productId = rows[0]!.id;

        // Embedding for style ranking.
        const vec = embed(styleDesc);
        await client.query(
          `INSERT INTO product_embeddings(product_id, embedding) VALUES ($1, $2::vector)`,
          [productId, toVectorLiteral(vec)],
        );

        // 1-2 variants for some products.
        const nVariants = rand() < 0.4 ? 2 : rand() < 0.6 ? 1 : 0;
        for (let vI = 0; vI < nVariants; vI++) {
          variantSeq += 1;
          await client.query(
            `INSERT INTO product_variants(product_id, sku, fabric, finish, size_label, price, currency)
             VALUES ($1,$2,$3,$4,$5,$6,'USD')`,
            [
              productId,
              `SKU-${productId}-${variantSeq}`,
              material,
              material2,
              vI === 0 ? 'standard' : 'large',
              round2(price * (1 + vI * 0.15)),
            ],
          );
        }
        productCount += 1;
      }
    }

    // Demo projects in different states.
    const projects = [
      { name: 'Riverside Loft — Living Room', status: 'planning', room: 'living_room' },
      { name: 'Oak Street Cafe — Refit', status: 'active', room: 'cafe' },
      { name: 'Hillview Master Suite', status: 'ordering', room: 'bedroom' },
    ];
    let projectCount = 0;
    for (const p of projects) {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO projects(name, status, room_type, owner_id) VALUES ($1,$2,$3,$4) RETURNING id`,
        [p.name, p.status, p.room, userIds.member],
      );
      const projectId = rows[0]!.id;
      for (const cat of ['sofa', 'chair', 'table', 'lighting', 'rug']) {
        await client.query(
          `INSERT INTO scope_items(project_id, category, description) VALUES ($1,$2,$3)`,
          [projectId, cat, `${cat} for ${p.room}`],
        );
        await client.query(
          `INSERT INTO budget_lines(project_id, category, planned_amount, committed_amount, spent_amount)
           VALUES ($1,$2,$3,$4,$5)`,
          [
            projectId,
            cat,
            round2(1000 + rand() * 3000),
            p.status === 'ordering' ? round2(500 + rand() * 1500) : 0,
            p.status === 'ordering' && rand() < 0.5 ? round2(rand() * 1000) : 0,
          ],
        );
      }
      projectCount += 1;
    }

    logger.info(
      { products: productCount, users: users.length, projects: projectCount },
      'seed complete',
    );
    return { products: productCount, users: users.length, projects: projectCount };
  });
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const force = process.argv.includes('--force');
  seed(force)
    .then((r) => logger.info(r, 'seed finished'))
    .catch((err) => {
      logger.error({ err: String(err) }, 'seed failed');
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
