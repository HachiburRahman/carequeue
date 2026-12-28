import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config.js';
import { one, pool, withTx } from '../../db/pool.js';
import { audit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { hashPassword, sha256, verifyPassword } from '../../lib/password.js';
import { route, router } from '../../lib/route.js';
import { notify } from '../notifications/service.js';
import { COOKIE, startSession } from './session.js';

// Slows down password and activation-code guessing.
router.use(
  ['/auth/login', '/auth/activate'],
  // Only failures count: everyone at one clinic shares a public IP address.
  rateLimit({ windowMs: 15 * 60_000, limit: 20, skipSuccessfulRequests: true, skip: () => config.isTest }),
);

// Verified against when the login is unknown, so both failures take the same time.
const DUMMY_HASH = await hashPassword('not-a-real-password');

const password = z.string().min(8).max(128);
// "1006-K7MNP2QR": the number is the patient's MRN, so a wrong guess counts against that patient only.
const activationCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{1,12}-?[A-Z0-9]{8}$/, 'Enter the whole code, including the number before the dash');

route({
  method: 'post',
  path: '/auth/login',
  tag: 'Auth',
  summary: 'Sign in (email for staff; phone or MRN for patients)',
  roles: 'public',
  body: z.object({ login: z.string().trim().min(3).max(200), password }),
  handler: async ({ body, res }) => {
    const user = await one(pool, 'SELECT id, password_hash, active FROM users WHERE login = $1', [
      body.login.toLowerCase(),
    ]);
    const valid = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !valid || !user.active)
      throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong login or password.');
    await startSession(pool, res, user.id);
  },
});

route({
  method: 'post',
  path: '/auth/activate',
  tag: 'Auth',
  summary: 'Create a patient login using the one-time code issued at the front desk',
  roles: 'public',
  body: z.object({ phone: z.string().trim().min(6).max(20), code: activationCode, password }),
  handler: async ({ body, res }) => {
    const passwordHash = await hashPassword(body.password);
    const mrn = `MRN-${body.code.slice(0, -8).replace('-', '')}`;
    const secret = body.code.slice(-8);
    const userId = await withTx(async (tx) => {
      const patient = await one(
        tx,
        `SELECT p.id, p.mrn, p.full_name, c.code_hash
           FROM patients p JOIN activation_codes c ON c.patient_id = p.id
          WHERE p.phone = $1 AND p.mrn = $2 AND p.user_id IS NULL
            AND c.expires_at > now() AND c.attempts < 5
          FOR UPDATE OF c`,
        [body.phone, mrn],
      );
      if (!patient) return null;
      if (patient.code_hash !== sha256(secret)) {
        // Committed on purpose: the attempt counter must survive the failure.
        await tx.query('UPDATE activation_codes SET attempts = attempts + 1 WHERE patient_id = $1', [
          patient.id,
        ]);
        return null;
      }
      // Relatives may share a phone, but only one of them can sign in with it.
      const taken = await one(tx, 'SELECT 1 FROM users WHERE login = $1', [body.phone]);
      const login = taken ? (patient.mrn as string).toLowerCase() : body.phone;
      const user = await one(
        tx,
        `INSERT INTO users (login, password_hash, full_name, role) VALUES ($1, $2, $3, 'PATIENT') RETURNING id`,
        [login, passwordHash, patient.full_name],
      );
      await tx.query('UPDATE patients SET user_id = $1 WHERE id = $2', [user.id, patient.id]);
      await tx.query('DELETE FROM activation_codes WHERE patient_id = $1', [patient.id]);
      if (taken)
        await notify(
          tx,
          patient.id,
          `Your phone number already has a CareQueue login. Sign in as ${patient.mrn} instead.`,
          `login:${patient.id}`,
        );
      await audit(tx, null, 'patient.account_activated', ['patient', patient.id]);
      return user.id as string;
    });
    if (!userId) throw new AppError(400, 'BAD_CODE', 'That code is not valid or has expired.');
    await startSession(pool, res, userId);
  },
});

route({
  method: 'post',
  path: '/auth/logout',
  tag: 'Auth',
  summary: 'Sign out and revoke the session',
  roles: 'any',
  handler: async ({ req, res }) => {
    await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [sha256(req.cookies[COOKIE])]);
    res.clearCookie(COOKIE, { path: '/' });
  },
});

route({
  method: 'get',
  path: '/auth/me',
  tag: 'Auth',
  summary: 'The signed-in user',
  roles: 'any',
  handler: async ({ actor }) => actor,
});
