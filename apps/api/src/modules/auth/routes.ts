import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config.js';
import { many, one, pool, withTx } from '../../db/pool.js';
import { audit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { hashPassword, sha256, verifyPassword } from '../../lib/password.js';
import { route, router } from '../../lib/route.js';
import { COOKIE, startSession } from './session.js';

// Slows down password and activation-code guessing.
router.use(
  ['/auth/login', '/auth/activate'],
  rateLimit({ windowMs: 15 * 60_000, limit: 20, skip: () => config.isTest }),
);

// Verified against when the login is unknown, so both failures take the same time.
const DUMMY_HASH = await hashPassword('not-a-real-password');

const password = z.string().min(8).max(128);

route({
  method: 'post',
  path: '/auth/login',
  tag: 'Auth',
  summary: 'Sign in (email for staff, phone for patients)',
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
  body: z.object({ phone: z.string().trim().min(6).max(20), code: z.string().trim().length(8), password }),
  handler: async ({ body, res }) => {
    const passwordHash = await hashPassword(body.password);
    const userId = await withTx(async (tx) => {
      const candidates = await many(
        tx,
        `SELECT p.id, p.full_name, c.code_hash
           FROM patients p JOIN activation_codes c ON c.patient_id = p.id
          WHERE p.phone = $1 AND p.user_id IS NULL AND c.expires_at > now() AND c.attempts < 5
          FOR UPDATE OF c`,
        [body.phone],
      );
      const patient = candidates.find((c) => c.code_hash === sha256(body.code.toUpperCase()));
      if (!patient) {
        // Committed on purpose: the attempt counter must survive the failure.
        await tx.query('UPDATE activation_codes SET attempts = attempts + 1 WHERE patient_id = ANY($1)', [
          candidates.map((c) => c.id),
        ]);
        return null;
      }
      const user = await one(
        tx,
        `INSERT INTO users (login, password_hash, full_name, role) VALUES ($1, $2, $3, 'PATIENT') RETURNING id`,
        [body.phone, passwordHash, patient.full_name],
      );
      await tx.query('UPDATE patients SET user_id = $1 WHERE id = $2', [user.id, patient.id]);
      await tx.query('DELETE FROM activation_codes WHERE patient_id = $1', [patient.id]);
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
