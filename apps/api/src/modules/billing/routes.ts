import type pg from 'pg';
import { z } from 'zod';
import { many, one, pool, withTx, type Db } from '../../db/pool.js';
import { audit } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { publish } from '../../lib/events.js';
import { idempotent } from '../../lib/idempotency.js';
import { route, type Actor } from '../../lib/route.js';

/** Largest discount the front desk can grant on its own. */
const DESK_DISCOUNT_LIMIT = 0.1;

const params = z.object({ id: z.uuid() });
const amount = z.number().int().positive().max(100_000_000);
const method = z.enum(['CASH', 'CARD', 'MOBILE']);
const reason = z.string().trim().min(3).max(300);

const SUMMARY = `
  SELECT i.id, i.number, i.created_at AS "createdAt", i.branch_id AS "branchId", i.patient_id AS "patientId",
         p.full_name AS "patientName", p.mrn, b.gross, b.discount, b.paid, b.due
    FROM invoices i
    JOIN invoice_balances b ON b.invoice_id = i.id
    JOIN patients p ON p.id = i.patient_id`;

function assertInvoiceAccess(actor: Actor, invoice: { patientId: string; branchId: number }) {
  if (actor.role === 'ADMIN') return;
  if (actor.role === 'RECEPTIONIST' && actor.branchId === invoice.branchId) return;
  if (actor.role === 'PATIENT' && actor.patientId === invoice.patientId) return;
  throw forbidden();
}

async function detail(db: Db, actor: Actor, id: string) {
  const invoice = await one(db, `${SUMMARY} WHERE i.id = $1`, [id]);
  if (!invoice) throw notFound('Invoice');
  assertInvoiceAccess(actor, invoice);
  return {
    ...invoice,
    lines: await many(
      db,
      `SELECT description, amount, voided_at IS NOT NULL AS voided FROM invoice_lines WHERE invoice_id = $1`,
      [id],
    ),
    payments: await many(
      db,
      `SELECT kind, amount, method, reason, created_at AS "createdAt" FROM payments
        WHERE invoice_id = $1 ORDER BY created_at`,
      [id],
    ),
  };
}

/** Locks the invoice so concurrent cashiers see each other's payments before deciding. */
async function lockInvoice(tx: pg.PoolClient, actor: Actor, id: string) {
  const row = await one(
    tx,
    `SELECT patient_id AS "patientId", branch_id AS "branchId" FROM invoices WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (!row) throw notFound('Invoice');
  assertInvoiceAccess(actor, row);
  const balance = await one(
    tx,
    'SELECT gross, discount, paid, due FROM invoice_balances WHERE invoice_id = $1',
    [id],
  );
  return { ...row, ...balance } as {
    patientId: string;
    branchId: number;
    gross: number;
    discount: number;
    paid: number;
    due: number;
  };
}

route({
  method: 'get',
  path: '/invoices',
  tag: 'Billing',
  summary: 'Invoices (patients see their own; reception sees their branch)',
  roles: ['PATIENT', 'RECEPTIONIST', 'ADMIN'],
  query: z.object({ patientId: z.uuid().optional(), unpaid: z.enum(['true', 'false']).optional() }),
  handler: ({ actor, query }) =>
    many(
      pool,
      `${SUMMARY}
        WHERE ($1::uuid IS NULL OR i.patient_id = $1)
          AND ($2::int IS NULL OR i.branch_id = $2)
          AND (NOT $3::boolean OR b.due <> 0)
        ORDER BY i.created_at DESC LIMIT 100`,
      [
        actor.role === 'PATIENT' ? actor.patientId : (query.patientId ?? null),
        actor.role === 'RECEPTIONIST' ? actor.branchId : null,
        query.unpaid === 'true',
      ],
    ),
});

route({
  method: 'get',
  path: '/invoices/:id',
  tag: 'Billing',
  summary: 'Invoice with lines and ledger',
  roles: ['PATIENT', 'RECEPTIONIST', 'ADMIN'],
  params,
  handler: ({ actor, params }) => detail(pool, actor, params.id),
});

for (const kind of ['PAYMENT', 'REFUND'] as const) {
  route({
    method: 'post',
    path: `/invoices/:id/${kind.toLowerCase()}s`,
    tag: 'Billing',
    summary: kind === 'PAYMENT' ? 'Take a full or partial payment' : 'Refund money',
    roles: ['RECEPTIONIST', 'ADMIN'],
    params,
    body: z.object({ amount, method, reason: kind === 'REFUND' ? reason : reason.optional() }),
    idempotent: true,
    handler: async ({ actor, params, body, idempotencyKey }) => {
      // Money movements must be safe to retry, so the key is mandatory here.
      if (!idempotencyKey) throw new AppError(400, 'KEY_REQUIRED', 'Idempotency-Key header is required.');
      return withTx((tx) =>
        idempotent(tx, actor.id, idempotencyKey, { kind, ...params, ...body }, async () => {
          const invoice = await lockInvoice(tx, actor, params.id);
          if (kind === 'PAYMENT' && body.amount > invoice.due)
            throw conflict('OVERPAYMENT', 'The amount is more than what is due.');
          if (kind === 'REFUND') {
            if (body.amount > invoice.paid)
              throw conflict('OVER_REFUND', 'Cannot refund more than was received.');
            // The desk may return credit; refunding a delivered, paid service needs a manager.
            if (actor.role !== 'ADMIN' && body.amount > -invoice.due)
              throw forbidden('Only a manager can refund more than the credit balance.');
          }
          await tx.query(
            `INSERT INTO payments (invoice_id, kind, amount, method, reason, received_by)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [params.id, kind, body.amount, body.method, body.reason ?? null, actor.id],
          );
          await audit(
            tx,
            actor,
            `invoice.${kind.toLowerCase()}`,
            ['invoice', params.id],
            body,
            invoice.branchId,
          );
          await publish(tx, { type: 'billing', branchId: invoice.branchId, patientId: invoice.patientId });
          return detail(tx, actor, params.id);
        }),
      );
    },
  });
}

route({
  method: 'post',
  path: '/invoices/:id/discount',
  tag: 'Billing',
  summary: 'Set the discount (above 10% needs a manager)',
  roles: ['RECEPTIONIST', 'ADMIN'],
  params,
  body: z.object({ amount: z.number().int().min(0), reason }),
  handler: ({ actor, params, body }) =>
    withTx(async (tx) => {
      const invoice = await lockInvoice(tx, actor, params.id);
      if (actor.role !== 'ADMIN' && body.amount > invoice.gross * DESK_DISCOUNT_LIMIT)
        throw forbidden('Discounts above 10% need a manager.');
      if (body.amount > invoice.gross - invoice.paid)
        throw conflict('DISCOUNT_TOO_LARGE', 'The discount is larger than the unpaid amount.');
      await tx.query('UPDATE invoices SET discount = $2, discount_reason = $3 WHERE id = $1', [
        params.id,
        body.amount,
        body.reason,
      ]);
      await audit(
        tx,
        actor,
        'invoice.discount',
        ['invoice', params.id],
        { from: invoice.discount, to: body.amount, reason: body.reason },
        invoice.branchId,
      );
      await publish(tx, { type: 'billing', branchId: invoice.branchId, patientId: invoice.patientId });
      return detail(tx, actor, params.id);
    }),
});
