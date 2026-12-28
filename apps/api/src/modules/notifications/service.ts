import { many, withTx, type Db } from '../../db/pool.js';
import { publish } from '../../lib/events.js';

/**
 * Queues a message in the caller's transaction (transactional outbox): it is sent
 * if and only if the business change commits. `dedupeKey` stops repeats.
 */
export async function notify(db: Db, patientId: string, message: string, dedupeKey: string) {
  const inserted = await db.query(
    `INSERT INTO notifications (patient_id, message, dedupe_key) VALUES ($1, $2, $3)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [patientId, message, dedupeKey],
  );
  if (inserted.rowCount) await publish(db, { type: 'notification', patientId });
}

export type SmsSender = (phone: string, message: string) => Promise<void>;

/** Stand-in for a real SMS gateway. Never logs the number or message body. */
export const simulatedSms: SmsSender = async (phone) => {
  console.log(`[sms:simulated] sent to ******${phone.slice(-4)}`);
};

const MAX_ATTEMPTS = 5;

/**
 * Delivers pending messages. SKIP LOCKED lets several instances run this without
 * sending the same message twice; failures back off exponentially.
 * Delivery is at-least-once: a crash between send and commit resends.
 */
export async function dispatchOutbox(send: SmsSender = simulatedSms) {
  return withTx(async (tx) => {
    const batch = await many(
      tx,
      `SELECT n.id, n.message, n.attempts, p.phone
         FROM notifications n JOIN patients p ON p.id = n.patient_id
        WHERE n.delivery_status = 'PENDING' AND n.next_attempt_at <= now()
        ORDER BY n.next_attempt_at LIMIT 20
        FOR UPDATE OF n SKIP LOCKED`,
    );
    for (const n of batch) {
      const attempts = n.attempts + 1;
      let status = 'SENT';
      try {
        await send(n.phone, n.message);
      } catch {
        status = attempts >= MAX_ATTEMPTS ? 'FAILED' : 'PENDING';
      }
      await tx.query(
        `UPDATE notifications SET delivery_status = $2, attempts = $3,
                next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`,
        [n.id, status, attempts, 2 ** attempts * 15],
      );
    }
    return batch.length;
  });
}
