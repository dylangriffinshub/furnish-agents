import { pool } from '../db/pool.js';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';

/**
 * NotificationProvider interface. The console/mock implementation is the
 * default so the system runs fully without third-party accounts. Twilio/email
 * are optional adapters, not requirements. Delivery is recorded; a send is
 * idempotent per idempotency_key so a retried digest never double-sends.
 */
export interface NotificationMessage {
  channel: string;
  recipient: string;
  subject?: string;
  body: string;
  /** When set, the same key never sends twice (idempotent digests). */
  idempotencyKey?: string;
}

export interface NotificationProvider {
  readonly name: string;
  deliver(msg: NotificationMessage): Promise<void>;
}

/** Console/mock provider — default; no external accounts needed. */
class ConsoleProvider implements NotificationProvider {
  readonly name = 'console';
  async deliver(msg: NotificationMessage): Promise<void> {
    logger.info(
      { channel: msg.channel, recipient: msg.recipient, subject: msg.subject },
      `NOTIFY[console] ${msg.subject ?? ''}: ${msg.body}`,
    );
  }
}

function selectProvider(): NotificationProvider {
  switch (config.notificationProvider) {
    case 'console':
      return new ConsoleProvider();
    // twilio/email adapters would slot in here; console is the safe default.
    default:
      return new ConsoleProvider();
  }
}

const provider = selectProvider();

/**
 * Send a notification. Records the row first (idempotent on idempotencyKey),
 * then delivers via the provider. A delivery failure is recorded and surfaced,
 * not swallowed.
 */
export async function sendNotification(msg: NotificationMessage): Promise<{ sent: boolean; skipped: boolean }> {
  // Idempotency: if a row with this key already exists and is sent, skip.
  if (msg.idempotencyKey) {
    const { rows } = await pool.query<{ status: string }>(
      'SELECT status FROM notifications WHERE idempotency_key = $1',
      [msg.idempotencyKey],
    );
    if (rows[0]?.status === 'sent') {
      logger.info({ key: msg.idempotencyKey }, 'notification already sent; skipping');
      return { sent: false, skipped: true };
    }
  }

  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO notifications(channel, recipient, subject, body, status, idempotency_key)
     VALUES ($1,$2,$3,$4,'pending',$5)
     ON CONFLICT (idempotency_key) DO UPDATE SET status='pending'
     RETURNING id`,
    [msg.channel, msg.recipient, msg.subject ?? null, msg.body, msg.idempotencyKey ?? null],
  );
  const id = rows[0]!.id;

  try {
    await provider.deliver(msg);
    await pool.query(`UPDATE notifications SET status='sent' WHERE id=$1`, [id]);
    return { sent: true, skipped: false };
  } catch (err) {
    await pool.query(`UPDATE notifications SET status='failed', error=$2 WHERE id=$1`, [
      id,
      String(err),
    ]);
    logger.error({ id, err: String(err) }, 'notification delivery failed');
    throw err;
  }
}

export const providerName = provider.name;
