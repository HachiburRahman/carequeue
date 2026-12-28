import type pg from 'pg';
import { one } from '../../db/pool.js';
import { AppError, conflict, forbidden, notFound, staleVersion } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { publish } from '../../lib/events.js';
import type { Actor } from '../../lib/route.js';

export type Item = {
  id: string;
  status: string;
  version: number;
  barcode: string | null;
  branchId: number;
  patientId: string;
  testName: string;
  turnaroundHours: number;
  parameters: Parameter[];
};
type Parameter = { name: string; unit: string; low: number; high: number };

/**
 * Locks an order item and checks that the caller's copy is current. Two people
 * working the same sample cannot silently overwrite each other.
 */
export async function lockItem(
  tx: pg.PoolClient,
  actor: Actor,
  id: string,
  version: number,
  ...allowed: string[]
): Promise<Item> {
  const item = await one<Item>(
    tx,
    `SELECT i.id, i.status, i.version, i.barcode, o.branch_id AS "branchId", o.patient_id AS "patientId",
            t.name AS "testName", t.turnaround_hours AS "turnaroundHours", t.parameters
       FROM order_items i JOIN test_orders o ON o.id = i.order_id JOIN lab_tests t ON t.id = i.test_id
      WHERE i.id = $1 FOR UPDATE OF i`,
    [id],
  );
  if (!item) throw notFound('Test');
  if (actor.branchId !== null && actor.branchId !== item.branchId)
    throw forbidden('This test belongs to another branch.');
  if (item.version !== version) throw staleVersion();
  if (!allowed.includes(item.status))
    throw conflict(
      'INVALID_STATE',
      `Not possible while the test is ${item.status.toLowerCase().replace(/_/g, ' ')}.`,
    );
  return item;
}

export async function moveItem(
  tx: pg.PoolClient,
  actor: Actor,
  item: Item,
  status: string,
  action: string,
  details: Record<string, unknown> = {},
) {
  await tx.query(
    'UPDATE order_items SET status = $2, version = version + 1, updated_at = now() WHERE id = $1',
    [item.id, status],
  );
  await audit(tx, actor, `test.${action}`, ['order_item', item.id], details, item.branchId);
  await publish(tx, { type: 'lab', branchId: item.branchId, patientId: item.patientId });
}

/** Flags are derived on the server so a report can never disagree with its reference range. */
export function evaluate(parameters: Parameter[], values: Record<string, number>) {
  const unknown = Object.keys(values).filter((name) => !parameters.some((p) => p.name === name));
  const missing = parameters.filter((p) => values[p.name] === undefined).map((p) => p.name);
  if (unknown.length || missing.length)
    throw new AppError(400, 'INVALID_RESULTS', 'Results must match the parameters of this test.', {
      missing,
      unknown,
    });
  return parameters.map((p) => {
    const value = values[p.name];
    return { ...p, value, flag: value < p.low ? 'LOW' : value > p.high ? 'HIGH' : 'NORMAL' };
  });
}
