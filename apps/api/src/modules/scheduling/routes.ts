import { z } from 'zod';
import { config } from '../../config.js';
import { many, one, pool, withTx } from '../../db/pool.js';
import { audit } from '../../lib/audit.js';
import { conflict, forbidden, staleVersion } from '../../lib/errors.js';
import { publish } from '../../lib/events.js';
import { route } from '../../lib/route.js';
import { voidCharges } from '../billing/service.js';
import { notify } from '../notifications/service.js';
import { assertSessionStaff, expectedStart, formatTime, lockSession } from './service.js';

const params = z.object({ id: z.uuid() });
const reason = z.string().trim().min(3).max(300);
const LIVE = ['BOOKED', 'CHECKED_IN', 'SKIPPED'];

route({
  method: 'get',
  path: '/branches',
  tag: 'Directory',
  summary: 'Branches',
  roles: 'public',
  handler: () => many(pool, 'SELECT id, code, name, address FROM branches ORDER BY name'),
});

route({
  method: 'get',
  path: '/doctors',
  tag: 'Directory',
  summary: 'Doctors',
  roles: 'any',
  handler: () =>
    many(
      pool,
      `SELECT d.id, u.full_name AS name, d.specialty, d.consultation_fee AS fee
         FROM doctors d JOIN users u ON u.id = d.user_id AND u.active ORDER BY u.full_name`,
    ),
});

route({
  method: 'get',
  path: '/sessions',
  tag: 'Scheduling',
  summary: 'Sessions with live availability',
  roles: 'any',
  query: z.object({
    branchId: z.coerce.number().int().optional(),
    doctorId: z.uuid().optional(),
    from: z.iso.date().optional(),
    days: z.coerce.number().int().min(1).max(31).default(7),
  }),
  handler: ({ actor, query }) =>
    many(
      pool,
      `SELECT s.id, s.doctor_id AS "doctorId", u.full_name AS "doctorName", d.specialty,
              d.consultation_fee AS fee, s.branch_id AS "branchId", b.name AS "branchName",
              s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.slot_minutes AS "slotMinutes",
              s.capacity, s.delay_minutes AS "delayMinutes", s.status, s.note, s.version,
              (s.capacity - COUNT(a.id))::int AS available
         FROM clinic_sessions s
         JOIN doctors d ON d.id = s.doctor_id JOIN users u ON u.id = d.user_id
         JOIN branches b ON b.id = s.branch_id
         LEFT JOIN appointments a ON a.session_id = s.id AND a.status <> 'CANCELLED'
        WHERE (s.starts_at AT TIME ZONE $1)::date >= COALESCE($2::date, (now() AT TIME ZONE $1)::date)
          AND (s.starts_at AT TIME ZONE $1)::date
              < COALESCE($2::date, (now() AT TIME ZONE $1)::date) + $3::int
          AND ($4::int IS NULL OR s.branch_id = $4)
          AND ($5::uuid IS NULL OR s.doctor_id = $5)
        GROUP BY s.id, u.full_name, d.id, b.name
        ORDER BY s.starts_at`,
      [
        config.timezone,
        query.from ?? null,
        query.days,
        query.branchId ?? null,
        actor.role === 'DOCTOR' ? actor.doctorId : (query.doctorId ?? null),
      ],
    ),
});

route({
  method: 'post',
  path: '/sessions',
  tag: 'Scheduling',
  summary: 'Open a consultation session',
  roles: ['ADMIN', 'RECEPTIONIST'],
  body: z
    .object({
      doctorId: z.uuid(),
      branchId: z.number().int(),
      startsAt: z.iso.datetime({ offset: true }),
      endsAt: z.iso.datetime({ offset: true }),
      slotMinutes: z.number().int().min(5).max(120),
    })
    .refine((b) => Date.parse(b.endsAt) - Date.parse(b.startsAt) >= b.slotMinutes * 60_000, {
      message: 'The session must be long enough for at least one slot',
      path: ['endsAt'],
    })
    .refine((b) => Date.parse(b.endsAt) > Date.now(), {
      message: 'Session is in the past',
      path: ['endsAt'],
    }),
  handler: ({ actor, body }) => {
    if (actor.role === 'RECEPTIONIST' && actor.branchId !== body.branchId) throw forbidden();
    const capacity = Math.floor(
      (Date.parse(body.endsAt) - Date.parse(body.startsAt)) / (body.slotMinutes * 60_000),
    );
    return withTx(async (tx) => {
      const row = await one(
        tx,
        `INSERT INTO clinic_sessions (doctor_id, branch_id, starts_at, ends_at, slot_minutes, capacity)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [body.doctorId, body.branchId, body.startsAt, body.endsAt, body.slotMinutes, capacity],
      );
      await audit(tx, actor, 'session.created', ['session', row.id], body, body.branchId);
      await publish(tx, { type: 'schedule', branchId: body.branchId, sessionId: row.id });
      return { id: row.id, capacity };
    });
  },
});

route({
  method: 'post',
  path: '/sessions/:id/delay',
  tag: 'Scheduling',
  summary: 'Announce a delay; every affected patient is told automatically',
  roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  params,
  body: z.object({ delayMinutes: z.number().int().min(0).max(480), reason, version: z.number().int() }),
  handler: ({ actor, params, body }) =>
    withTx(async (tx) => {
      const session = await lockSession(tx, params.id);
      assertSessionStaff(actor, session);
      if (session.version !== body.version) throw staleVersion();
      if (session.status !== 'SCHEDULED') throw conflict('SESSION_CLOSED', 'This session is not active.');
      await tx.query(
        'UPDATE clinic_sessions SET delay_minutes = $2, note = $3, version = version + 1 WHERE id = $1',
        [params.id, body.delayMinutes, body.reason],
      );
      const affected = await many(
        tx,
        `SELECT id, patient_id, serial_no FROM appointments WHERE session_id = $1 AND status = ANY($2)`,
        [params.id, LIVE],
      );
      for (const a of affected) {
        const at = formatTime(expectedStart({ ...session, delayMinutes: body.delayMinutes }, a.serial_no));
        await notify(
          tx,
          a.patient_id,
          `${session.doctorName}'s schedule changed. Your serial ${a.serial_no} is now expected around ${at}.`,
          `delay:${a.id}:${session.version}`,
        );
      }
      await audit(
        tx,
        actor,
        'session.delayed',
        ['session', params.id],
        { from: session.delayMinutes, to: body.delayMinutes, reason: body.reason },
        session.branchId,
      );
      await publish(tx, { type: 'schedule', branchId: session.branchId, sessionId: params.id });
      return { notified: affected.length };
    }),
});

route({
  method: 'post',
  path: '/sessions/:id/cancel',
  tag: 'Scheduling',
  summary: 'Cancel a session; patients are flagged for rebooking and notified',
  roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  params,
  body: z.object({ reason, version: z.number().int() }),
  handler: ({ actor, params, body }) =>
    withTx(async (tx) => {
      const session = await lockSession(tx, params.id);
      assertSessionStaff(actor, session);
      if (session.version !== body.version) throw staleVersion();
      if (session.status !== 'SCHEDULED') throw conflict('SESSION_CLOSED', 'This session is not active.');
      const busy = await one(
        tx,
        `SELECT 1 FROM appointments WHERE session_id = $1 AND status = 'IN_CONSULTATION'`,
        [params.id],
      );
      if (busy) throw conflict('ROOM_BUSY', 'A consultation is in progress. Complete it first.');
      await tx.query(
        `UPDATE clinic_sessions SET status = 'CANCELLED', note = $2, version = version + 1 WHERE id = $1`,
        [params.id, body.reason],
      );
      const affected = await many(
        tx,
        `UPDATE appointments SET status = 'NEEDS_RESCHEDULE'
          WHERE session_id = $1 AND status = ANY($2) RETURNING id, patient_id`,
        [params.id, LIVE],
      );
      await voidCharges(
        tx,
        'APPOINTMENT',
        affected.map((a) => a.id),
      );
      for (const a of affected) {
        await notify(
          tx,
          a.patient_id,
          `${session.doctorName}'s session on ${formatTime(session.startsAt)} is cancelled. Please choose another time.`,
          `cancel:${a.id}`,
        );
      }
      await audit(
        tx,
        actor,
        'session.cancelled',
        ['session', params.id],
        { reason: body.reason, affected: affected.length },
        session.branchId,
      );
      await publish(tx, { type: 'schedule', branchId: session.branchId, sessionId: params.id });
      return { notified: affected.length };
    }),
});
