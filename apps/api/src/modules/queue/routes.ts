import { z } from 'zod';
import { many, one, pool, withTx } from '../../db/pool.js';
import { forbidden, notFound } from '../../lib/errors.js';
import { idempotent } from '../../lib/idempotency.js';
import { route } from '../../lib/route.js';
import { assertSessionStaff, expectedStart } from '../scheduling/service.js';
import { QUEUE_ORDER, advance, book, callNext, cancel, checkIn } from './service.js';

const params = z.object({ id: z.uuid() });
const reason = z.string().trim().min(3).max(300);

route({
  method: 'post',
  path: '/appointments',
  tag: 'Appointments',
  summary: 'Book a slot (omit serialNo for the next free one)',
  roles: ['PATIENT', 'RECEPTIONIST', 'ADMIN'],
  body: z.object({
    sessionId: z.uuid(),
    patientId: z.uuid().optional(),
    serialNo: z.number().int().positive().optional(),
  }),
  idempotent: true,
  handler: ({ actor, body, idempotencyKey }) => {
    const patientId = body.patientId ?? actor.patientId;
    if (!patientId) throw notFound('Patient');
    return withTx((tx) =>
      idempotent(tx, actor.id, idempotencyKey, body, () => book(tx, actor, { ...body, patientId })),
    );
  },
});

route({
  method: 'get',
  path: '/appointments/mine',
  tag: 'Appointments',
  summary: 'My appointments with live queue position and estimated time',
  roles: ['PATIENT'],
  handler: async ({ actor }) => {
    const rows = await many(
      pool,
      `SELECT a.id, a.status, a.serial_no AS "serialNo", s.id AS "sessionId", s.starts_at AS "startsAt",
              s.slot_minutes AS "slotMinutes", s.delay_minutes AS "delayMinutes", s.note,
              s.doctor_id AS "doctorId", u.full_name AS "doctorName", b.name AS "branchName",
              ahead.n AS "peopleAhead", pace.minutes AS "avgMinutes", room.serial_no AS "nowServing"
         FROM appointments a
         JOIN clinic_sessions s ON s.id = a.session_id
         JOIN branches b ON b.id = s.branch_id
         JOIN doctors d ON d.id = s.doctor_id JOIN users u ON u.id = d.user_id
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS n FROM appointments o
            WHERE o.session_id = s.id AND o.id <> a.id
              AND (o.status = 'IN_CONSULTATION'
                   OR (o.status IN ('CHECKED_IN', 'BOOKED')
                       AND (o.requeued_at IS NULL AND (a.requeued_at IS NOT NULL OR o.serial_no < a.serial_no)
                            OR o.requeued_at < a.requeued_at)))
         ) ahead ON true
         LEFT JOIN LATERAL (
           SELECT AVG(EXTRACT(EPOCH FROM completed_at - called_at) / 60)::float AS minutes
             FROM appointments WHERE session_id = s.id AND status = 'COMPLETED'
         ) pace ON true
         LEFT JOIN appointments room ON room.session_id = s.id AND room.status = 'IN_CONSULTATION'
        WHERE a.patient_id = $1
        ORDER BY s.starts_at DESC LIMIT 30`,
      [actor.patientId],
    );
    return rows.map((r) => {
      const waiting = r.status === 'BOOKED' || r.status === 'CHECKED_IN';
      // Before the session starts the timetable is the best guess; afterwards the doctor's real pace.
      const minutes = r.avgMinutes ? Math.max(r.avgMinutes, 3) : r.slotMinutes;
      const fromQueue =
        Math.max(Date.now(), r.startsAt.getTime() + r.delayMinutes * 60_000) +
        r.peopleAhead * minutes * 60_000;
      return {
        ...r,
        peopleAhead: waiting ? r.peopleAhead : null,
        expectedAt: waiting
          ? new Date(r.startsAt.getTime() > Date.now() ? expectedStart(r, r.serialNo).getTime() : fromQueue)
          : null,
      };
    });
  },
});

route({
  method: 'get',
  path: '/sessions/:id/queue',
  tag: 'Queue',
  summary: 'Live queue for one session',
  roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  params,
  handler: async ({ actor, params }) => {
    const session = await one(
      pool,
      `SELECT s.id, s.doctor_id AS "doctorId", s.branch_id AS "branchId", u.full_name AS "doctorName",
              s.starts_at AS "startsAt", s.capacity, s.delay_minutes AS "delayMinutes", s.status, s.version
         FROM clinic_sessions s JOIN doctors d ON d.id = s.doctor_id JOIN users u ON u.id = d.user_id
        WHERE s.id = $1`,
      [params.id],
    );
    if (!session) throw notFound('Session');
    assertSessionStaff(actor, session);
    const appointments = await many(
      pool,
      `SELECT a.id, a.serial_no AS "serialNo", a.status, a.patient_id AS "patientId",
              p.full_name AS "patientName", p.mrn, a.checked_in_at AS "checkedInAt"
         FROM appointments a JOIN patients p ON p.id = a.patient_id
        WHERE a.session_id = $1 AND a.status <> 'CANCELLED'
        ORDER BY ${QUEUE_ORDER}`,
      [params.id],
    );
    return { session, appointments };
  },
});

route({
  method: 'post',
  path: '/appointments/:id/cancel',
  tag: 'Appointments',
  summary: 'Cancel an appointment',
  roles: ['PATIENT', 'RECEPTIONIST', 'ADMIN'],
  params,
  body: z.object({ reason }),
  handler: async ({ actor, params, body }) => {
    await withTx((tx) => cancel(tx, actor, params.id, body.reason));
  },
});

route({
  method: 'post',
  path: '/appointments/:id/reschedule',
  tag: 'Appointments',
  summary: 'Move to another session; the old slot is released only if the new one is secured',
  roles: ['PATIENT', 'RECEPTIONIST', 'ADMIN'],
  params,
  body: z.object({ sessionId: z.uuid() }),
  idempotent: true,
  handler: ({ actor, params, body, idempotencyKey }) =>
    withTx((tx) =>
      idempotent(tx, actor.id, idempotencyKey, { ...params, ...body }, async () => {
        const owner = await one(tx, 'SELECT patient_id FROM appointments WHERE id = $1', [params.id]);
        if (!owner) throw notFound('Appointment');
        if (actor.role === 'PATIENT' && owner.patient_id !== actor.patientId) throw forbidden();
        await cancel(tx, actor, params.id, 'Rescheduled');
        return book(tx, actor, { sessionId: body.sessionId, patientId: owner.patient_id });
      }),
    ),
});

route({
  method: 'post',
  path: '/appointments/:id/check-in',
  tag: 'Queue',
  summary: 'Patient has arrived; raises the consultation invoice',
  roles: ['RECEPTIONIST', 'ADMIN'],
  params,
  handler: async ({ actor, params }) => {
    await withTx((tx) => checkIn(tx, actor, params.id));
  },
});

route({
  method: 'post',
  path: '/sessions/:id/call-next',
  tag: 'Queue',
  summary: 'Call the next checked-in patient',
  roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
  params,
  handler: ({ actor, params }) => withTx((tx) => callNext(tx, actor, params.id)),
});

for (const [action, summary] of [
  ['complete', 'Finish the consultation'],
  ['skip', 'Called patient did not appear'],
  ['requeue', 'A skipped patient has returned'],
] as const) {
  route({
    method: 'post',
    path: `/appointments/:id/${action}`,
    tag: 'Queue',
    summary,
    roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
    params,
    handler: async ({ actor, params }) => {
      await withTx((tx) => advance(tx, actor, params.id, action));
    },
  });
}
