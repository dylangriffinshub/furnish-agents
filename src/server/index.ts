import '../config/env.js';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { z } from 'zod';
import { config } from '../config/index.js';
import { logger, newCorrelationId } from '../lib/logger.js';
import { pool, closePool } from '../db/pool.js';
import { authenticate, issueToken } from '../lib/auth.js';
import { requireAuth, requireRole } from './middleware.js';
import { queueDepth } from '../lib/queue.js';
import { listOpenReviews, claimReview, approveReview, rejectReview } from '../ingestion/review.js';
import { ingestFixtures } from '../ingestion/run-fixtures.js';
import { generateDesign } from '../design/agent.js';
import {
  createProjectFromProposal,
  requestPurchaseOrderApproval,
  decideApproval,
  answerProjectQuestion,
  sendProjectDigest,
} from '../project/agent.js';
import { DesignRequestSchema, CanonicalProductSchema } from '../lib/schemas.js';
import { providerName } from '../notifications/index.js';

const app = new Hono();

// Correlation id + structured request logging on every request.
app.use('*', async (c, next) => {
  const correlationId = c.req.header('x-correlation-id') ?? newCorrelationId('req');
  c.header('x-correlation-id', correlationId);
  const start = Date.now();
  await next();
  logger.info(
    { correlationId, method: c.req.method, path: c.req.path, status: c.res.status, ms: Date.now() - start },
    'request',
  );
});

// --- Health ---
app.get('/healthz', (c) => c.json({ ok: true }));
app.get('/readyz', async (c) => {
  try {
    await pool.query('SELECT 1');
    return c.json({ ok: true, db: 'up', notifications: providerName, llm: config.llm.live ? 'live' : 'stub' });
  } catch {
    return c.json({ ok: false, db: 'down' }, 503);
  }
});

// --- Auth ---
app.post('/api/login', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ email: z.string().email(), password: z.string() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'email and password required' }, 400);
  const user = await authenticate(parsed.data.email, parsed.data.password);
  if (!user) return c.json({ error: 'invalid credentials' }, 401);
  return c.json({ token: issueToken(user), user });
});

app.get('/api/me', requireAuth, (c) => c.json({ user: c.get('user') }));

// --- Catalog ---
app.get('/api/products', requireAuth, async (c) => {
  const category = c.req.query('category');
  const limit = Math.min(Number(c.req.query('limit') ?? 30), 100);
  const params: unknown[] = [];
  let where = 'WHERE archived_at IS NULL';
  if (category) {
    params.push(category);
    where += ` AND category = $${params.length}`;
  }
  params.push(limit);
  const { rows } = await pool.query(
    `SELECT id, name, brand, category, price, currency, stock_status, lead_time_days,
            width_cm, depth_cm, height_cm, style_descriptor
     FROM products ${where} ORDER BY id DESC LIMIT $${params.length}`,
    params,
  );
  return c.json({ products: rows });
});

// --- Ingestion ---
app.post('/api/ingest/fixtures', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const result = await ingestFixtures();
  return c.json(result);
});

app.get('/api/reviews', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const items = await listOpenReviews();
  return c.json({ reviews: items });
});

app.post('/api/reviews/claim', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const item = await claimReview(c.get('user').id);
  return c.json({ review: item });
});

const ApproveSchema = z.object({
  version: z.number().int(),
  edits: CanonicalProductSchema.partial().nullable().optional(),
});
app.post('/api/reviews/:id/approve', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  const parsed = ApproveSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'version required' }, 400);
  const result = await approveReview(id, parsed.data.version, parsed.data.edits ?? null, c.get('user'));
  if (!result.ok) return c.json(result, result.conflict ? 409 : 400);
  return c.json(result);
});

app.post('/api/reviews/:id/reject', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ version: z.number().int() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'version required' }, 400);
  const result = await rejectReview(id, parsed.data.version, c.get('user'));
  if (!result.ok) return c.json(result, result.conflict ? 409 : 400);
  return c.json(result);
});

// --- Design ---
app.post('/api/design', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = DesignRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid design request', issues: parsed.error.issues }, 400);
  }
  const result = await generateDesign(parsed.data, c.get('user').id);
  if (!result.ok) return c.json(result, 422);
  return c.json(result);
});

// --- Projects ---
app.post('/api/projects/from-proposal', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({ proposalId: z.number().int(), name: z.string(), roomType: z.string() })
    .safeParse(body);
  if (!parsed.success) return c.json({ error: 'proposalId, name, roomType required' }, 400);
  const result = await createProjectFromProposal(
    parsed.data.proposalId,
    parsed.data.name,
    parsed.data.roomType,
    c.get('user'),
  );
  return c.json(result);
});

app.get('/api/projects/:id/answer', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const question = c.req.query('q') ?? '';
  const result = await answerProjectQuestion(id, question);
  return c.json(result);
});

app.post('/api/pos/:id/request-approval', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const result = await requestPurchaseOrderApproval(id, c.get('user'));
  return c.json(result);
});

app.post('/api/approvals/:id/decide', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ decision: z.enum(['approved', 'rejected']) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'decision required' }, 400);
  const result = await decideApproval(id, parsed.data.decision, c.get('user'));
  if (!result.ok) return c.json(result, 400);
  return c.json(result);
});

app.get('/api/approvals', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const { rows } = await pool.query(
    `SELECT a.id, a.kind, a.entity_id, a.status, a.requested_by, a.created_at
     FROM approvals a WHERE a.status='pending' ORDER BY a.id`,
  );
  return c.json({ approvals: rows });
});

app.post('/api/projects/:id/digest', requireAuth, requireRole('admin', 'reviewer'), async (c) => {
  const id = Number(c.req.param('id'));
  const period = c.req.query('period') ?? new Date().toISOString().slice(0, 10);
  const result = await sendProjectDigest(id, period);
  return c.json(result);
});

// --- Ops ---
app.get('/api/queue/:name/depth', requireAuth, requireRole('admin'), async (c) => {
  const depth = await queueDepth(c.req.param('name') ?? 'ingestion');
  return c.json(depth);
});

// --- Static web UI ---
app.use('/*', serveStatic({ root: './web' }));

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  logger.info({ port: info.port, env: config.env, llm: config.llm.live ? 'live' : 'stub' }, 'server listening');
});

// Graceful shutdown: drain HTTP, close pool.
function shutdown(signal: string): void {
  logger.info({ signal }, 'shutting down');
  server.close(() => {
    closePool().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export { app };
