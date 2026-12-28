import { many, pool, withTx } from './db/pool.js';
import { publish } from './lib/events.js';
import { audit } from './lib/audit.js';
import { voidCharges } from './modules/billing/service.js';
import { dispatchOutbox, notify } from './modules/notifications/service.js';

/** How long after a session's (delayed) end before it is closed automatically. */
const GRACE = '2 hours';

/**
 * Closes finished sessions: absentees become no-shows, and anyone who arrived but
 * was never seen is flagged for rebooking and not charged.
 */
export async function closeFinishedSessions() {
  return withTx(async (tx) => {
    const sessions = await many(
      tx,
      `UPDATE clinic_sessions s SET status = 'CLOSED', version = version + 1
        WHERE s.id IN (
          SELECT id FROM clinic_sessions
           WHERE status = 'SCHEDULED'
             AND ends_at + make_interval(mins => delay_minutes) + $1::interval < now()
             AND NOT EXISTS (SELECT 1 FROM appointments a
                              WHERE a.session_id = clinic_sessions.id AND a.status = 'IN_CONSULTATION')
           FOR UPDATE SKIP LOCKED)
        RETURNING s.id, s.branch_id`,
      [GRACE],
    );
    for (const s of sessions) {
      await tx.query(
        `UPDATE appointments SET status = 'NO_SHOW' WHERE session_id = $1 AND status IN ('BOOKED', 'SKIPPED')`,
        [s.id],
      );
      const unseen = await many(
        tx,
        `UPDATE appointments SET status = 'NEEDS_RESCHEDULE'
          WHERE session_id = $1 AND status = 'CHECKED_IN' RETURNING id, patient_id`,
        [s.id],
      );
      await voidCharges(
        tx,
        'APPOINTMENT',
        unseen.map((a) => a.id),
      );
      for (const a of unseen)
        await notify(
          tx,
          a.patient_id,
          'Sorry we could not see you. Please book another time.',
          `unseen:${a.id}`,
        );
      await audit(tx, null, 'session.closed', ['session', s.id], { unseen: unseen.length }, s.branch_id);
      await publish(tx, { type: 'schedule', branchId: s.branch_id, sessionId: s.id });
    }
    return sessions.length;
  });
}

async function cleanUp() {
  await pool.query('DELETE FROM auth_sessions WHERE expires_at < now()');
  await pool.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
}

/** In-process scheduler. Every job is safe to run on several instances at once. */
export function startJobs() {
  const every = (ms: number, name: string, job: () => Promise<unknown>) => {
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await job();
      } catch (err) {
        console.error(`job ${name} failed`, err);
      } finally {
        running = false;
      }
    }, ms);
    timer.unref();
    return timer;
  };
  const timers = [
    every(5_000, 'outbox', () => dispatchOutbox()),
    every(60_000, 'close-sessions', closeFinishedSessions),
    every(3_600_000, 'clean-up', cleanUp),
  ];
  return () => timers.forEach(clearInterval);
}
