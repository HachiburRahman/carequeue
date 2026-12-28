import type pg from 'pg';
import { one } from '../db/pool.js';
import { conflict } from './errors.js';
import { sha256 } from './password.js';

/**
 * Makes a retried request (double click, flaky network) return the original
 * result instead of acting twice. Must run inside the operation's transaction:
 * a concurrent duplicate blocks on the primary key until the first one commits,
 * and a failed operation rolls the key back so the client can retry.
 */
export async function idempotent<T>(
  tx: pg.PoolClient,
  userId: string,
  key: string | undefined,
  request: unknown,
  operation: () => Promise<T>,
): Promise<T> {
  if (!key) return operation();
  const hash = sha256(JSON.stringify(request));
  const inserted = await tx.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [userId, key, hash],
  );
  if (inserted.rowCount === 0) {
    const prior = await one<{ request_hash: string; response: T }>(
      tx,
      'SELECT request_hash, response FROM idempotency_keys WHERE user_id = $1 AND key = $2',
      [userId, key],
    );
    if (prior!.request_hash !== hash)
      throw conflict('IDEMPOTENCY_MISMATCH', 'This request key was already used for a different request.');
    return prior!.response;
  }
  const result = await operation();
  await tx.query('UPDATE idempotency_keys SET response = $3 WHERE user_id = $1 AND key = $2', [
    userId,
    key,
    JSON.stringify(result),
  ]);
  return result;
}
