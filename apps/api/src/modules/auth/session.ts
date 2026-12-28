import { randomBytes } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import { config } from '../../config.js';
import { one, pool, type Db } from '../../db/pool.js';
import { sha256 } from '../../lib/password.js';
import type { Actor } from '../../lib/route.js';

export const COOKIE = 'sid';

export async function startSession(db: Db, res: Response, userId: string) {
  const token = randomBytes(32).toString('base64url');
  await db.query('INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [
    sha256(token),
    userId,
    new Date(Date.now() + config.sessionTtlMs),
  ]);
  res.cookie(COOKIE, token, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: config.cookieSameSite,
    maxAge: config.sessionTtlMs,
    path: '/',
  });
}

export async function findActor(token: string): Promise<Actor | undefined> {
  return one<Actor>(
    pool,
    `SELECT u.id, u.role, u.full_name AS name, u.branch_id AS "branchId",
            p.id AS "patientId", d.id AS "doctorId"
       FROM auth_sessions s
       JOIN users u ON u.id = s.user_id AND u.active
       LEFT JOIN patients p ON p.user_id = u.id
       LEFT JOIN doctors d ON d.user_id = u.id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
}

/** Server-side sessions: deactivating a user or signing out takes effect immediately. */
export const authenticate: RequestHandler = async (req, _res, next) => {
  const token = req.cookies?.[COOKIE];
  if (token) req.actor = await findActor(token);
  next();
};
