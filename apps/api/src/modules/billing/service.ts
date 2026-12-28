import type pg from 'pg';
import { many, one } from '../../db/pool.js';
import { publish } from '../../lib/events.js';

type Charge = { description: string; amount: number; sourceType: 'APPOINTMENT' | 'TEST'; sourceId: string };

export async function createInvoice(
  tx: pg.PoolClient,
  patientId: string,
  branchId: number,
  charges: Charge[],
) {
  const invoice = await one<{ id: string }>(
    tx,
    'INSERT INTO invoices (patient_id, branch_id) VALUES ($1, $2) RETURNING id',
    [patientId, branchId],
  );
  for (const c of charges) {
    await tx.query(
      `INSERT INTO invoice_lines (invoice_id, description, amount, source_type, source_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [invoice!.id, c.description, c.amount, c.sourceType, c.sourceId],
    );
  }
  await publish(tx, { type: 'billing', branchId, patientId });
  return invoice!.id;
}

/** Removes a charge when its service will not happen. Money already paid shows up as credit. */
export async function voidCharges(tx: pg.PoolClient, sourceType: Charge['sourceType'], sourceIds: string[]) {
  const voided = await many(
    tx,
    `UPDATE invoice_lines l SET voided_at = now() FROM invoices i
      WHERE i.id = l.invoice_id AND l.source_type = $1 AND l.source_id = ANY($2) AND l.voided_at IS NULL
      RETURNING i.branch_id, i.patient_id`,
    [sourceType, sourceIds],
  );
  for (const v of voided)
    await publish(tx, { type: 'billing', branchId: v.branch_id, patientId: v.patient_id });
}
