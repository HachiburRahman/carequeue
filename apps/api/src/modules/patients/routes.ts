import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { many, one, pool, withTx } from '../../db/pool.js';
import { audit, auditView } from '../../lib/audit.js';
import { conflict, notFound } from '../../lib/errors.js';
import { sha256 } from '../../lib/password.js';
import { route } from '../../lib/route.js';

const FIELDS = `p.id, p.mrn, p.full_name AS "fullName", p.phone, p.dob, p.gender, p.address,
                p.user_id IS NOT NULL AS "hasAccount"`;

route({
  method: 'get',
  path: '/patients',
  tag: 'Patients',
  summary: 'Search the organisation-wide patient register by phone, MRN or name',
  roles: ['RECEPTIONIST', 'DOCTOR', 'LAB_TECH', 'ADMIN'],
  query: z.object({ q: z.string().trim().min(3).max(100) }),
  handler: ({ query }) => {
    const prefix = `${query.q.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
    return many(
      pool,
      `SELECT ${FIELDS} FROM patients p
        WHERE p.phone LIKE $1 OR lower(p.mrn) LIKE $1 OR lower(p.full_name) LIKE $1
        ORDER BY p.full_name LIMIT 20`,
      [prefix],
    );
  },
});

route({
  method: 'post',
  path: '/patients',
  tag: 'Patients',
  summary: 'Register a patient (once, for every branch)',
  roles: ['RECEPTIONIST', 'ADMIN'],
  body: z.object({
    fullName: z.string().trim().min(2).max(100),
    phone: z.string().regex(/^01\d{9}$/, 'Use an 11-digit mobile number starting with 01'),
    dob: z.iso.date().refine((d) => new Date(d) <= new Date(), 'Date of birth cannot be in the future'),
    gender: z.enum(['F', 'M', 'OTHER']),
    address: z.string().trim().max(300).optional(),
  }),
  handler: ({ actor, body }) =>
    withTx(async (tx) => {
      const patient = await one(
        tx,
        `INSERT INTO patients AS p (full_name, phone, dob, gender, address) VALUES ($1, $2, $3, $4, $5)
         RETURNING ${FIELDS}`,
        [body.fullName, body.phone, body.dob, body.gender, body.address ?? null],
      );
      await audit(tx, actor, 'patient.registered', ['patient', patient.id]);
      return patient;
    }),
});

route({
  method: 'get',
  path: '/patients/:id',
  tag: 'Patients',
  summary: 'Patient profile with cross-branch history (every view is audited)',
  roles: ['RECEPTIONIST', 'DOCTOR', 'ADMIN'],
  params: z.object({ id: z.uuid() }),
  handler: async ({ actor, params }) => {
    const patient = await one(pool, `SELECT ${FIELDS} FROM patients p WHERE p.id = $1`, [params.id]);
    if (!patient) throw notFound('Patient');
    await auditView(pool, actor, 'patient.viewed', ['patient', params.id]);
    const appointments = await many(
      pool,
      `SELECT a.id, a.status, a.serial_no AS "serialNo", s.starts_at AS "startsAt",
              b.name AS branch, u.full_name AS doctor
         FROM appointments a
         JOIN clinic_sessions s ON s.id = a.session_id
         JOIN branches b ON b.id = s.branch_id
         JOIN doctors d ON d.id = s.doctor_id JOIN users u ON u.id = d.user_id
        WHERE a.patient_id = $1 ORDER BY s.starts_at DESC LIMIT 20`,
      [params.id],
    );
    // Least privilege: the front desk sees progress, never clinical values.
    const tests = await many(
      pool,
      `SELECT i.id, t.name, i.status, o.created_at AS "orderedAt", b.name AS branch,
              CASE WHEN $2 THEN r.results END AS results
         FROM order_items i
         JOIN test_orders o ON o.id = i.order_id
         JOIN lab_tests t ON t.id = i.test_id
         JOIN branches b ON b.id = o.branch_id
         LEFT JOIN reports r ON r.order_item_id = i.id AND r.status = 'RELEASED'
        WHERE o.patient_id = $1 ORDER BY o.created_at DESC LIMIT 50`,
      [params.id, actor.role === 'DOCTOR'],
    );
    return { ...patient, appointments, tests };
  },
});

route({
  method: 'post',
  path: '/patients/:id/activation-code',
  tag: 'Patients',
  summary: 'Issue a one-time code so the patient can create a login',
  roles: ['RECEPTIONIST', 'ADMIN'],
  params: z.object({ id: z.uuid() }),
  handler: ({ actor, params }) =>
    withTx(async (tx) => {
      const patient = await one(tx, 'SELECT user_id, mrn FROM patients WHERE id = $1 FOR UPDATE', [
        params.id,
      ]);
      if (!patient) throw notFound('Patient');
      if (patient.user_id) throw conflict('HAS_ACCOUNT', 'This patient already has a login.');
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alike characters
      const secret = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
      await tx.query(
        `INSERT INTO activation_codes (patient_id, code_hash, expires_at)
         VALUES ($1, $2, now() + interval '24 hours')
         ON CONFLICT (patient_id) DO UPDATE SET code_hash = $2, expires_at = now() + interval '24 hours', attempts = 0`,
        [params.id, sha256(secret)],
      );
      await audit(tx, actor, 'patient.activation_code_issued', ['patient', params.id]);
      // The MRN number in front says whose code it is.
      return { code: `${patient.mrn.slice('MRN-'.length)}-${secret}`, expiresInHours: 24 };
    }),
});
