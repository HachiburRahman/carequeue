import type { Db } from '../db/pool.js';
import type { Actor } from './route.js';

/** Call inside the same transaction as the change, so there is never one without the other. */
export async function audit(
  db: Db,
  actor: Actor | null,
  action: string,
  entity: [type: string, id: string],
  details: Record<string, unknown> = {},
  branchId: number | null = actor?.branchId ?? null,
) {
  await db.query(
    `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, branch_id, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [actor?.id ?? null, action, entity[0], entity[1], branchId, details],
  );
}
