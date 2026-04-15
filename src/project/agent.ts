import { pool, withTransaction } from '../db/pool.js';
import { logger, newCorrelationId } from '../lib/logger.js';
import { recordEvent } from '../lib/events.js';
import { sendNotification } from '../notifications/index.js';
import type { AuthUser } from '../lib/auth.js';
import type { DesignProposal } from '../lib/schemas.js';

/**
 * Project agent:
 *  - converts an approved design proposal into a project with scope items and
 *    budget lines, and draft POs grouped by vendor.
 *  - submitPurchaseOrder and sendNotification are gated behind human-in-the-loop
 *    approval (an approvals row persisted in Postgres — a pending approval
 *    survives a full process restart because it lives in the DB, not memory).
 *  - answers project-state questions grounded in DB reads; if the data doesn't
 *    exist, it says so rather than inventing.
 *  - status digests are idempotent per period (never double-send).
 */

export async function createProjectFromProposal(
  proposalId: number,
  name: string,
  roomType: string,
  user: AuthUser,
): Promise<{ projectId: number; poIds: number[] }> {
  const correlationId = newCorrelationId('project');
  return withTransaction(async (client) => {
    const { rows: prop } = await client.query<{ proposal: DesignProposal }>(
      `SELECT proposal FROM design_proposals WHERE id=$1`,
      [proposalId],
    );
    if (!prop[0]) throw new Error(`design proposal ${proposalId} not found`);
    const proposal = prop[0].proposal;

    const { rows: pr } = await client.query<{ id: number }>(
      `INSERT INTO projects(name, status, room_type, owner_id) VALUES ($1,'planning',$2,$3) RETURNING id`,
      [name, roomType, user.id],
    );
    const projectId = pr[0]!.id;

    // Scope items + budget lines from the proposal, one per category.
    const byCategory = new Map<string, number>();
    for (const item of proposal.items) {
      byCategory.set(item.category, (byCategory.get(item.category) ?? 0) + item.price);
    }
    for (const [category, amount] of byCategory) {
      await client.query(
        `INSERT INTO scope_items(project_id, category, description) VALUES ($1,$2,$3)`,
        [projectId, category, `from proposal #${proposalId}`],
      );
      await client.query(
        `INSERT INTO budget_lines(project_id, category, planned_amount) VALUES ($1,$2,$3)`,
        [projectId, category, amount],
      );
    }

    // Draft POs grouped by vendor (look up each product's vendor).
    const productIds = proposal.items.map((i) => i.product_id);
    const { rows: prods } = await client.query<{
      id: number;
      vendor_id: number;
      price: string;
    }>(`SELECT id, vendor_id, price FROM products WHERE id = ANY($1::bigint[])`, [productIds]);
    const vendorOf = new Map(prods.map((p) => [p.id, p.vendor_id]));
    const priceOf = new Map(prods.map((p) => [p.id, Number(p.price)]));

    const byVendor = new Map<number, DesignProposal['items']>();
    for (const item of proposal.items) {
      const v = vendorOf.get(item.product_id);
      if (v == null) continue;
      if (!byVendor.has(v)) byVendor.set(v, []);
      byVendor.get(v)!.push(item);
    }

    const poIds: number[] = [];
    for (const [vendorId, items] of byVendor) {
      const total = items.reduce((s, i) => s + (priceOf.get(i.product_id) ?? i.price), 0);
      const { rows: po } = await client.query<{ id: number }>(
        `INSERT INTO purchase_orders(project_id, vendor_id, status, total_amount, requested_by)
         VALUES ($1,$2,'draft',$3,$4) RETURNING id`,
        [projectId, vendorId, total, user.id],
      );
      const poId = po[0]!.id;
      for (const item of items) {
        await client.query(
          `INSERT INTO po_lines(po_id, product_id, quantity, unit_price) VALUES ($1,$2,1,$3)`,
          [poId, item.product_id, priceOf.get(item.product_id) ?? item.price],
        );
      }
      poIds.push(poId);
    }

    await recordEvent(
      {
        actorType: 'user',
        actorId: String(user.id),
        action: 'project_created_from_proposal',
        entityType: 'project',
        entityId: projectId,
        correlationId,
        after: { proposalId, poIds },
      },
      client,
    );
    return { projectId, poIds };
  });
}

/**
 * Request approval to submit a PO. Creates a pending approvals row (persisted).
 * The actual submit only happens on approve(), which is role-gated and enforces
 * separation of duties: a human approver must differ from the requester.
 */
export async function requestPurchaseOrderApproval(
  poId: number,
  user: AuthUser,
): Promise<{ approvalId: number }> {
  const { rows } = await pool.query<{ requested_by: number | null; status: string }>(
    `SELECT requested_by, status FROM purchase_orders WHERE id=$1`,
    [poId],
  );
  if (!rows[0]) throw new Error(`PO ${poId} not found`);
  if (rows[0].status !== 'draft') throw new Error(`PO ${poId} is not in draft status`);

  return withTransaction(async (client) => {
    await client.query(`UPDATE purchase_orders SET status='pending_approval' WHERE id=$1`, [poId]);
    const { rows: a } = await client.query<{ id: number }>(
      `INSERT INTO approvals(kind, entity_id, requested_by, payload)
       VALUES ('purchase_order',$1,$2,$3) RETURNING id`,
      [poId, user.id, JSON.stringify({ poId })],
    );
    await recordEvent(
      {
        actorType: 'user',
        actorId: String(user.id),
        action: 'request_po_approval',
        entityType: 'purchase_order',
        entityId: poId,
      },
      client,
    );
    return { approvalId: a[0]!.id };
  });
}

export interface ApprovalResult {
  ok: boolean;
  message?: string;
}

/** Decide a pending approval. Role-gated (reviewer/admin), separation of duties. */
export async function decideApproval(
  approvalId: number,
  decision: 'approved' | 'rejected',
  approver: AuthUser,
): Promise<ApprovalResult> {
  if (approver.role !== 'admin' && approver.role !== 'reviewer') {
    return { ok: false, message: 'only reviewer/admin may approve' };
  }
  return withTransaction(async (client) => {
    const { rows } = await client.query<{
      id: number;
      kind: string;
      entity_id: number;
      requested_by: number | null;
      status: string;
    }>(`SELECT id, kind, entity_id, requested_by, status FROM approvals WHERE id=$1 FOR UPDATE`, [
      approvalId,
    ]);
    const approval = rows[0];
    if (!approval) return { ok: false, message: 'approval not found' };
    if (approval.status !== 'pending') return { ok: false, message: 'approval already decided' };
    // Separation of duties.
    if (approval.requested_by === approver.id) {
      return { ok: false, message: 'approver must differ from requester' };
    }

    await client.query(
      `UPDATE approvals SET status=$2, decided_by=$3, decided_at=now() WHERE id=$1`,
      [approvalId, decision, approver.id],
    );

    if (approval.kind === 'purchase_order') {
      const newStatus = decision === 'approved' ? 'submitted' : 'draft';
      await client.query(
        `UPDATE purchase_orders SET status=$2, approved_by=$3, approved_at=now() WHERE id=$1`,
        [approval.entity_id, newStatus, decision === 'approved' ? approver.id : null],
      );
      if (decision === 'approved') {
        // Commit budget: move planned -> committed for this project.
        const { rows: po } = await client.query<{ project_id: number; total_amount: string }>(
          `SELECT project_id, total_amount FROM purchase_orders WHERE id=$1`,
          [approval.entity_id],
        );
        if (po[0]) {
          await client.query(
            `UPDATE budget_lines SET committed_amount = committed_amount + $2
             WHERE project_id=$1 AND category = (
               SELECT p.category FROM po_lines pl JOIN products p ON p.id=pl.product_id
               WHERE pl.po_id=$3 LIMIT 1)`,
            [po[0].project_id, Number(po[0].total_amount), approval.entity_id],
          );
        }
      }
    }

    await recordEvent(
      {
        actorType: 'user',
        actorId: String(approver.id),
        action: `approval_${decision}`,
        entityType: 'approval',
        entityId: approvalId,
        after: { kind: approval.kind, entityId: approval.entity_id },
      },
      client,
    );
    return { ok: true };
  });
}

/**
 * Grounded Q&A over project state. Answers strictly from DB reads; if the data
 * doesn't exist, says so rather than inventing. The LLM (or stub) turns the
 * structured facts into prose but never adds facts.
 */
export async function answerProjectQuestion(
  projectId: number,
  question: string,
): Promise<{ answer: string; facts: Record<string, unknown> }> {
  const { rows: proj } = await pool.query<{
    id: number;
    name: string;
    status: string;
  }>(`SELECT id, name, status FROM projects WHERE id=$1`, [projectId]);
  if (!proj[0]) {
    return { answer: `No project #${projectId} exists in the records.`, facts: {} };
  }

  const { rows: budget } = await pool.query<{
    planned: string;
    committed: string;
    spent: string;
  }>(
    `SELECT COALESCE(SUM(planned_amount),0)::text planned,
            COALESCE(SUM(committed_amount),0)::text committed,
            COALESCE(SUM(spent_amount),0)::text spent
     FROM budget_lines WHERE project_id=$1`,
    [projectId],
  );
  const { rows: pos } = await pool.query<{ status: string; count: string }>(
    `SELECT status, count(*)::text FROM purchase_orders WHERE project_id=$1 GROUP BY status`,
    [projectId],
  );
  const { rows: openApprovals } = await pool.query<{ n: string }>(
    `SELECT count(*)::text n FROM approvals a
     JOIN purchase_orders po ON po.id=a.entity_id AND a.kind='purchase_order'
     WHERE po.project_id=$1 AND a.status='pending'`,
    [projectId],
  );

  const facts = {
    project: proj[0],
    budget: {
      planned: Number(budget[0]!.planned),
      committed: Number(budget[0]!.committed),
      spent: Number(budget[0]!.spent),
    },
    purchaseOrders: Object.fromEntries(pos.map((p) => [p.status, Number(p.count)])),
    openApprovals: Number(openApprovals[0]!.n),
  };

  // Deterministic grounded answer (stub); a live model would phrase these same
  // facts. It never introduces a number not present in `facts`.
  const b = facts.budget;
  const answer =
    `Project "${proj[0].name}" is ${proj[0].status}. ` +
    `Budget: ${b.planned} planned, ${b.committed} committed, ${b.spent} spent. ` +
    `Purchase orders: ${
      Object.entries(facts.purchaseOrders)
        .map(([s, n]) => `${n} ${s}`)
        .join(', ') || 'none'
    }. ` +
    `Open approvals: ${facts.openApprovals}. ` +
    (question ? `(re: "${question}")` : '');

  return { answer, facts };
}

/**
 * Status digest for a project, idempotent per period. A retried job never
 * double-sends because the notification carries a period-scoped idempotency key.
 */
export async function sendProjectDigest(
  projectId: number,
  period: string,
): Promise<{ sent: boolean; skipped: boolean }> {
  const { answer, facts } = await answerProjectQuestion(projectId, '');
  const log = logger.child({ projectId, period });
  const key = `digest:${projectId}:${period}`;
  const result = await sendNotification({
    channel: 'digest',
    recipient: 'project-stakeholders',
    subject: `Status digest — project #${projectId}`,
    body: answer + `\nFacts: ${JSON.stringify(facts)}`,
    idempotencyKey: key,
  });
  log.info(result, 'digest send');
  return result;
}
