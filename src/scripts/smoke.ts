import '../config/env.js';
import { config } from '../config/index.js';

/**
 * Smoke test: hits the running server's health checks and exercises one read
 * path per agent. CD runs this post-deploy against the target environment.
 * Usage: BASE_URL=https://staging.example npm run smoke
 */
const base = process.env.BASE_URL ?? `http://localhost:${config.port}`;

async function main(): Promise<void> {
  const checks: Array<{ name: string; run: () => Promise<void> }> = [];
  let token = '';

  const get = async (path: string, auth = true): Promise<Response> =>
    fetch(`${base}${path}`, { headers: auth ? { authorization: `Bearer ${token}` } : {} });

  checks.push({
    name: 'healthz',
    run: async () => {
      const r = await fetch(`${base}/healthz`);
      if (!r.ok) throw new Error(`healthz ${r.status}`);
    },
  });
  checks.push({
    name: 'readyz',
    run: async () => {
      const r = await fetch(`${base}/readyz`);
      if (!r.ok) throw new Error(`readyz ${r.status}`);
    },
  });
  checks.push({
    name: 'login',
    run: async () => {
      const r = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'rey@furnish.example', password: 'password123' }),
      });
      if (!r.ok) throw new Error(`login ${r.status}`);
      token = ((await r.json()) as { token: string }).token;
    },
  });
  checks.push({
    name: 'catalog read (ingestion domain)',
    run: async () => {
      const r = await get('/api/products?limit=1');
      if (!r.ok) throw new Error(`products ${r.status}`);
    },
  });
  checks.push({
    name: 'design read',
    run: async () => {
      const r = await fetch(`${base}/api/design`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          room_type: 'living_room',
          style_preferences: 'warm minimalist',
          constraints: { room_width_cm: 450, room_depth_cm: 380, budget_total: 8000, max_lead_time_days: 60, exclude_materials: [] },
        }),
      });
      if (!r.ok) throw new Error(`design ${r.status}`);
    },
  });
  checks.push({
    name: 'project Q&A read',
    run: async () => {
      const r = await get('/api/projects/1/answer?q=status');
      if (!r.ok) throw new Error(`project answer ${r.status}`);
    },
  });

  let failed = 0;
  for (const c of checks) {
    try {
      await c.run();
      // eslint-disable-next-line no-console
      console.log(`  ✅ ${c.name}`);
    } catch (err) {
      failed += 1;
      // eslint-disable-next-line no-console
      console.error(`  ❌ ${c.name}: ${String(err)}`);
    }
  }
  // eslint-disable-next-line no-console
  console.log(failed ? `\nSMOKE FAILED (${failed})` : '\nSmoke OK');
  process.exit(failed ? 1 : 0);
}

main();
