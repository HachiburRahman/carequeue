import type pg from 'pg';
import { many, one, type Db } from '../../db/pool.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { publish } from '../../lib/events.js';
import type { Actor } from '../../lib/route.js';
import { createInvoice, voidCharges } from '../billing/service.js';
import { notify } from '../notifications/service.js';
import {
  assertSessionStaff,
  expectedStart,
  formatTime,
  lockSession,
  type SessionRow,
} from '../scheduling/service.js';

/** Returned patients who had been skipped wait behind those already present. */
export const QUEUE_ORDER = 'requeued_at NULLS FIRST, serial_no';

export type AppointmentRow = {
  id: string;
  sessionId: string;
  patientId: string;
  serialNo: number;
  status: string;
};

const announce = (db: Db, session: SessionRow, patientId?: string) =>
  publish(db, { type: 'queue', branchId: session.branchId, sessionId: session.id, patientId });

export async function book(
  tx: pg.PoolClient,
  actor: Actor,
  input: { sessionId: string; patientId: string; serialNo?: number },
) {
  const session = await lockSession(tx, input.sessionId);
  if (actor.role === 'PATIENT' && actor.patientId !== input.patientId) throw forbidden();
  if (actor.role === 'RECEPTIONIST' && actor.branchId !== session.branchId) throw forbidden();
  if (session.status !== 'SCHEDULED')
    throw conflict('SESSION_CLOSED', 'This session is not open for booking.');
  if (session.endsAt.getTime() + session.delayMinutes * 60_000 < Date.now())
    throw conflict('SESSION_ENDED', 'This session has already ended.');

  const taken = new Set(
    (
      await many(tx, `SELECT serial_no FROM appointments WHERE session_id = $1 AND status <> 'CANCELLED'`, [
        session.id,
      ])
    ).map((r) => r.serial_no),
  );
  let serial = input.serialNo;
  if (serial === undefined) {
    // Prefer a slot that has not passed, so a late walk-in does not jump the queue.
    const free = Array.from({ length: session.capacity }, (_, i) => i + 1).filter((n) => !taken.has(n));
    // A slot has passed once the next one has begun.
    serial = free.find((n) => expectedStart(session, n + 1).getTime() > Date.now()) ?? free.at(-1);
    if (serial === undefined) throw conflict('SESSION_FULL', 'No slots are left in this session.');
  } else if (serial > session.capacity) {
    throw conflict('NO_SUCH_SLOT', 'That serial does not exist in this session.');
  } else if (taken.has(serial)) {
    throw conflict('SLOT_TAKEN', 'That slot was just taken. Pick another one.');
  }

  const row = await one<{ id: string }>(
    tx,
    `INSERT INTO appointments (session_id, patient_id, serial_no, booked_by) VALUES ($1, $2, $3, $4) RETURNING id`,
    [session.id, input.patientId, serial, actor.id],
  );
  const at = expectedStart(session, serial);
  await notify(
    tx,
    input.patientId,
    `Booked with ${session.doctorName}: serial ${serial}, expected around ${formatTime(at)}.`,
    `booked:${row!.id}`,
  );
  await audit(tx, actor, 'appointment.booked', ['appointment', row!.id], { serial }, session.branchId);
  await announce(tx, session, input.patientId);
  return { id: row!.id, serialNo: serial, expectedAt: at.toISOString() };
}

/** Loads an appointment under its session's lock, so its status cannot change underneath us. */
export async function lockAppointment(tx: pg.PoolClient, id: string) {
  const ref = await one<{ session_id: string }>(tx, 'SELECT session_id FROM appointments WHERE id = $1', [
    id,
  ]);
  if (!ref) throw notFound('Appointment');
  const session = await lockSession(tx, ref.session_id);
  const appointment = await one<AppointmentRow>(
    tx,
    `SELECT id, session_id AS "sessionId", patient_id AS "patientId", serial_no AS "serialNo", status
       FROM appointments WHERE id = $1 FOR UPDATE`,
    [id],
  );
  return { session, appointment: appointment! };
}

function requireStatus(appointment: AppointmentRow, ...allowed: string[]) {
  if (!allowed.includes(appointment.status))
    throw conflict(
      'INVALID_STATE',
      `Not possible while the appointment is ${appointment.status.toLowerCase().replace(/_/g, ' ')}.`,
    );
}

export async function cancel(tx: pg.PoolClient, actor: Actor, id: string, reason: string) {
  const { session, appointment } = await lockAppointment(tx, id);
  if (actor.role === 'PATIENT') {
    if (actor.patientId !== appointment.patientId) throw forbidden();
    requireStatus(appointment, 'BOOKED', 'NEEDS_RESCHEDULE');
  } else {
    assertSessionStaff(actor, session);
    requireStatus(appointment, 'BOOKED', 'CHECKED_IN', 'SKIPPED', 'NEEDS_RESCHEDULE');
  }
  await tx.query(`UPDATE appointments SET status = 'CANCELLED', cancel_reason = $2 WHERE id = $1`, [
    id,
    reason,
  ]);
  await voidCharges(tx, 'APPOINTMENT', [id]);
  await audit(tx, actor, 'appointment.cancelled', ['appointment', id], { reason }, session.branchId);
  await announce(tx, session, appointment.patientId);
  return appointment;
}

export async function checkIn(tx: pg.PoolClient, actor: Actor, id: string) {
  const { session, appointment } = await lockAppointment(tx, id);
  assertSessionStaff(actor, session);
  requireStatus(appointment, 'BOOKED');
  if (!session.isToday)
    throw conflict('NOT_TODAY', 'Patients can only be checked in on the day of the session.');
  await tx.query(`UPDATE appointments SET status = 'CHECKED_IN', checked_in_at = now() WHERE id = $1`, [id]);
  const { fee } = (await one(tx, 'SELECT consultation_fee AS fee FROM doctors WHERE id = $1', [
    session.doctorId,
  ]))!;
  await createInvoice(tx, appointment.patientId, session.branchId, [
    {
      description: `Consultation: ${session.doctorName}`,
      amount: fee,
      sourceType: 'APPOINTMENT',
      sourceId: id,
    },
  ]);
  await audit(tx, actor, 'appointment.checked_in', ['appointment', id], {}, session.branchId);
  await announce(tx, session, appointment.patientId);
}

/** A patient who was skipped and came back has a new turn, so they are told again. */
const noticeKey = (kind: 'turn' | 'soon', a: { id: string; requeued_at: Date | null }) =>
  `${kind}:${a.id}:${a.requeued_at?.getTime() ?? 0}`;

export async function callNext(tx: pg.PoolClient, actor: Actor, sessionId: string) {
  const session = await lockSession(tx, sessionId);
  assertSessionStaff(actor, session);
  if (session.status !== 'SCHEDULED') throw conflict('SESSION_CLOSED', 'This session is not active.');
  if (!session.isToday) throw conflict('NOT_TODAY', 'This session is not today.');
  const busy = await one(
    tx,
    `SELECT 1 FROM appointments WHERE session_id = $1 AND status = 'IN_CONSULTATION'`,
    [sessionId],
  );
  if (busy) throw conflict('ROOM_BUSY', 'Finish the current consultation before calling the next patient.');

  const waiting = await many<{ id: string; patient_id: string; serial_no: number; requeued_at: Date | null }>(
    tx,
    `SELECT id, patient_id, serial_no, requeued_at FROM appointments
      WHERE session_id = $1 AND status = 'CHECKED_IN' ORDER BY ${QUEUE_ORDER} LIMIT 3`,
    [sessionId],
  );
  const [next, , soon] = waiting;
  if (!next) throw conflict('QUEUE_EMPTY', 'Nobody is checked in and waiting.');
  await tx.query(`UPDATE appointments SET status = 'IN_CONSULTATION', called_at = now() WHERE id = $1`, [
    next.id,
  ]);
  await notify(
    tx,
    next.patient_id,
    `It is your turn: ${session.doctorName} is ready for serial ${next.serial_no}.`,
    noticeKey('turn', next),
  );
  // Lets someone who stepped out walk back in time.
  if (soon)
    await notify(
      tx,
      soon.patient_id,
      `Almost your turn: one patient is ahead of you for ${session.doctorName}.`,
      noticeKey('soon', soon),
    );
  await audit(tx, actor, 'appointment.called', ['appointment', next.id], {}, session.branchId);
  await announce(tx, session);
  return { id: next.id, serialNo: next.serial_no };
}

const TRANSITIONS = {
  complete: { from: 'IN_CONSULTATION', set: `status = 'COMPLETED', completed_at = now()` },
  skip: { from: 'IN_CONSULTATION', set: `status = 'SKIPPED'` },
  requeue: { from: 'SKIPPED', set: `status = 'CHECKED_IN', requeued_at = now()` },
} as const;

export async function advance(tx: pg.PoolClient, actor: Actor, id: string, action: keyof typeof TRANSITIONS) {
  const { session, appointment } = await lockAppointment(tx, id);
  assertSessionStaff(actor, session);
  requireStatus(appointment, TRANSITIONS[action].from);
  await tx.query(`UPDATE appointments SET ${TRANSITIONS[action].set} WHERE id = $1`, [id]);
  await audit(tx, actor, `appointment.${action}`, ['appointment', id], {}, session.branchId);
  await announce(tx, session, appointment.patientId);
}
