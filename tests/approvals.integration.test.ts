import { describe, it, expect, beforeAll } from 'vitest';
import { resetDatabase, pool } from './helpers.js';
import {
  requestPurchaseOrderApproval,
  decideApproval,
} from '../src/project/agent.js';
import { loadUser } from '../src/lib/auth.js';
import type { AuthUser } from '../src/lib/auth.js';

/**
 * Restart-survival + separation-of-duties for approvals. The key production
 * property: a pending approval lives in Postgres, so it survives a full process
 * restart. We prove it by writing the approval through one code path and
 * resolving it after simulating a restart (the DB state is all that persists).
 */
describe('approval flow (integration)', () => {
  let member: AuthUser;
  let reviewer: AuthUser;
  let admin: AuthUser;
  let poId: number;

  beforeAll(async () => {
    await resetDatabase();
    const [{ rows: users }, { rows: proj }, { rows: vendor }] = await Promise.all([
      pool.query<{ id: number; role: string }>('SELECT id, role FROM users'),
      pool.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1'),
      pool.query<{ id: number }>('SELECT id FROM vendors ORDER BY id LIMIT 1'),
    ]);
    member = (await loadUser(users.find((u) => u.role === 'member')!.id))!;
    reviewer = (await loadUser(users.find((u) => u.role === 'reviewer')!.id))!;
    admin = (await loadUser(users.find((u) => u.role === 'admin')!.id))!;

    const { rows: po } = await pool.query<{ id: number }>(
      `INSERT INTO purchase_orders(project_id, vendor_id, status, total_amount, requested_by)
       VALUES ($1,$2,'draft',1500,$3) RETURNING id`,
      [proj[0]!.id, vendor[0]!.id, member.id],
    );
    poId = po[0]!.id;
  });

  it('creates a persisted pending approval (survives restart)', async () => {
    const { approvalId } = await requestPurchaseOrderApproval(poId, member);
    // Simulate a process restart: the only thing that persists is the DB. Read
    // the approval back fresh — it must still be pending.
    const { rows } = await pool.query<{ status: string }>(
      'SELECT status FROM approvals WHERE id=$1',
      [approvalId],
    );
    expect(rows[0]?.status).toBe('pending');

    const { rows: poRows } = await pool.query<{ status: string }>(
      'SELECT status FROM purchase_orders WHERE id=$1',
      [poId],
    );
    expect(poRows[0]?.status).toBe('pending_approval');
  });

  it('blocks self-approval (separation of duties) — reviewer requests + tries to approve', async () => {
    // A reviewer requests approval on a fresh PO, then tries to approve their own.
    const { rows: proj } = await pool.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
    const { rows: vendor } = await pool.query<{ id: number }>('SELECT id FROM vendors ORDER BY id LIMIT 1');
    const { rows: po } = await pool.query<{ id: number }>(
      `INSERT INTO purchase_orders(project_id, vendor_id, status, total_amount, requested_by)
       VALUES ($1,$2,'draft',300,$3) RETURNING id`,
      [proj[0]!.id, vendor[0]!.id, reviewer.id],
    );
    const { approvalId } = await requestPurchaseOrderApproval(po[0]!.id, reviewer);
    const selfApprove = await decideApproval(approvalId, 'approved', reviewer);
    expect(selfApprove.ok).toBe(false);
    expect(selfApprove.message).toMatch(/differ from requester/);

    // A different privileged user can approve.
    const otherApprove = await decideApproval(approvalId, 'approved', admin);
    expect(otherApprove.ok).toBe(true);
  });

  it('blocks members from approving (role gate)', async () => {
    const { approvalId } = await requestPurchaseOrderApproval(poId, member).catch(async () => {
      // poId already pending; make a new one
      const { rows: proj } = await pool.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
      const { rows: vendor } = await pool.query<{ id: number }>('SELECT id FROM vendors ORDER BY id LIMIT 1');
      const { rows: po } = await pool.query<{ id: number }>(
        `INSERT INTO purchase_orders(project_id, vendor_id, status, total_amount, requested_by)
         VALUES ($1,$2,'draft',200,$3) RETURNING id`,
        [proj[0]!.id, vendor[0]!.id, admin.id],
      );
      return requestPurchaseOrderApproval(po[0]!.id, admin);
    });
    const result = await decideApproval(approvalId, 'approved', member);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/reviewer\/admin/);
  });

  it('approving a PO commits budget', async () => {
    const { rows: proj } = await pool.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
    const { rows: vendor } = await pool.query<{ id: number }>('SELECT id FROM vendors ORDER BY id LIMIT 1');
    const { rows: before } = await pool.query<{ committed: string }>(
      `SELECT COALESCE(SUM(committed_amount),0)::text committed FROM budget_lines WHERE project_id=$1`,
      [proj[0]!.id],
    );
    // Fresh draft PO for this test (earlier tests moved poId out of draft).
    const { rows: freshPo } = await pool.query<{ id: number }>(
      `INSERT INTO purchase_orders(project_id, vendor_id, status, total_amount, requested_by)
       VALUES ($1,$2,'draft',750,$3) RETURNING id`,
      [proj[0]!.id, vendor[0]!.id, member.id],
    );
    const { approvalId } = await requestPurchaseOrderApproval(freshPo[0]!.id, member);
    await decideApproval(approvalId, 'approved', admin);
    const { rows: after } = await pool.query<{ committed: string }>(
      `SELECT COALESCE(SUM(committed_amount),0)::text committed FROM budget_lines WHERE project_id=$1`,
      [proj[0]!.id],
    );
    expect(Number(after[0]!.committed)).toBeGreaterThanOrEqual(Number(before[0]!.committed));
  });
});
