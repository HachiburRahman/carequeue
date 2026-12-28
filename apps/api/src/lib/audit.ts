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

/**
 * Records that someone read a sensitive record. Screens refresh themselves, so
 * repeat reads within a few minutes are one access, not many.
 */
export async function auditView(
  db: Db,
  actor: Actor,
  action: string,
  entity: [type: string, id: string],
  branchId: number | null = actor.branchId,
) {
  await db.query(
    `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, branch_id)
     SELECT $1::uuid, $2::text, $3::text, $4::text, $5::int
      WHERE NOT EXISTS (SELECT 1 FROM audit_log
                         WHERE entity_type = $3 AND entity_id = $4 AND actor_id = $1 AND action = $2
                           AND created_at > now() - interval '5 minutes')`,
    [actor.id, action, entity[0], entity[1], branchId],
  );
}
