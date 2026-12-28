import type pg from 'pg';
import { config } from '../../config.js';
import { one } from '../../db/pool.js';
import { forbidden, notFound } from '../../lib/errors.js';
import type { Actor } from '../../lib/route.js';

export type SessionRow = {
  id: string;
  doctorId: string;
  branchId: number;
  startsAt: Date;
  endsAt: Date;
  slotMinutes: number;
  capacity: number;
  delayMinutes: number;
  status: 'SCHEDULED' | 'CANCELLED' | 'CLOSED';
  version: number;
  doctorName: string;
  isToday: boolean;
};

/**
 * Locks the session row. Booking, calling, delaying and cancelling all go through
 * this lock, so changes to one session happen one at a time.
 */
export async function lockSession(tx: pg.PoolClient, id: string): Promise<SessionRow> {
  const session = await one<SessionRow>(
    tx,
    `SELECT s.id, s.doctor_id AS "doctorId", s.branch_id AS "branchId", s.starts_at AS "startsAt",
            s.ends_at AS "endsAt", s.slot_minutes AS "slotMinutes", s.capacity,
            s.delay_minutes AS "delayMinutes", s.status, s.version, u.full_name AS "doctorName",
            (s.starts_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date AS "isToday"
       FROM clinic_sessions s
       JOIN doctors d ON d.id = s.doctor_id JOIN users u ON u.id = d.user_id
      WHERE s.id = $1 FOR UPDATE OF s`,
    [id, config.timezone],
  );
  if (!session) throw notFound('Session');
  return session;
}

/** Doctors manage their own sessions, reception its own branch, managers everything. */
export function assertSessionStaff(actor: Actor, session: { doctorId: string; branchId: number }) {
  if (actor.role === 'ADMIN') return;
  if (actor.role === 'DOCTOR' && actor.doctorId === session.doctorId) return;
  if (actor.role === 'RECEPTIONIST' && actor.branchId === session.branchId) return;
  throw forbidden('This session is outside your branch or schedule.');
}

export const formatTime = (date: Date) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);

export const expectedStart = (
  s: Pick<SessionRow, 'startsAt' | 'slotMinutes' | 'delayMinutes'>,
  serial: number,
) => new Date(s.startsAt.getTime() + ((serial - 1) * s.slotMinutes + s.delayMinutes) * 60_000);
