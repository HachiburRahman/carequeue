import { z } from 'zod';
import { many, one, pool, withTx } from '../../db/pool.js';
import { audit, auditView } from '../../lib/audit.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import { publish } from '../../lib/events.js';
import { idempotent } from '../../lib/idempotency.js';
import { route } from '../../lib/route.js';
import { createInvoice, voidCharges } from '../billing/service.js';
import { notify } from '../notifications/service.js';
import { evaluate, lockItem, moveItem } from './service.js';

const params = z.object({ id: z.uuid() });
const version = z.number().int();
const reason = z.string().trim().min(3).max(500);

route({
  method: 'get',
  path: '/tests',
  tag: 'Directory',
  summary: 'Test catalogue',
  roles: 'any',
  handler: () =>
    many(
      pool,
      `SELECT id, code, name, sample_type AS "sampleType", price, turnaround_hours AS "turnaroundHours",
              parameters FROM lab_tests ORDER BY name`,
    ),
});

route({
  method: 'post',
  path: '/test-orders',
  tag: 'Diagnostics',
  summary: 'Order tests and raise the invoice in one step',
  roles: ['RECEPTIONIST', 'DOCTOR', 'ADMIN'],
  body: z.object({
    patientId: z.uuid(),
    branchId: z.number().int().optional(),
    testIds: z.array(z.number().int()).min(1).max(20),
  }),
  idempotent: true,
  handler: ({ actor, body, idempotencyKey }) =>
    withTx((tx) =>
      idempotent(tx, actor.id, idempotencyKey, body, async () => {
        const branchId = actor.branchId ?? body.branchId;
        if (!branchId) throw conflict('BRANCH_REQUIRED', 'Choose the branch that will collect the sample.');
        const patient = await one(tx, 'SELECT id FROM patients WHERE id = $1', [body.patientId]);
        if (!patient) throw notFound('Patient');
        const testIds = [...new Set(body.testIds)];
        const tests = await many(tx, 'SELECT id, name, price FROM lab_tests WHERE id = ANY($1)', [testIds]);
        if (tests.length !== testIds.length) throw notFound('Test');
        const order = await one(
          tx,
          'INSERT INTO test_orders (patient_id, branch_id, ordered_by) VALUES ($1, $2, $3) RETURNING id',
          [body.patientId, branchId, actor.id],
        );
        const charges = [];
        for (const test of tests) {
          const item = await one(
            tx,
            'INSERT INTO order_items (order_id, test_id) VALUES ($1, $2) RETURNING id',
            [order.id, test.id],
          );
          await audit(tx, actor, 'test.ordered', ['order_item', item.id], { test: test.name }, branchId);
          charges.push({
            description: test.name,
            amount: test.price,
            sourceType: 'TEST' as const,
            sourceId: item.id,
          });
        }
        const invoiceId = await createInvoice(tx, body.patientId, branchId, charges);
        await publish(tx, { type: 'lab', branchId, patientId: body.patientId });
        return { orderId: order.id, invoiceId };
      }),
    ),
});

route({
  method: 'get',
  path: '/lab/worklist',
  tag: 'Diagnostics',
  summary: 'Tests in progress, overdue first',
  roles: ['LAB_TECH', 'PATHOLOGIST', 'RECEPTIONIST', 'ADMIN'],
  query: z.object({
    status: z
      .enum(['ORDERED', 'SAMPLE_COLLECTED', 'IN_PROCESSING', 'AWAITING_REVIEW', 'RELEASED'])
      .optional(),
  }),
  handler: ({ actor, query }) =>
    many(
      pool,
      `SELECT i.id, i.status, i.version, i.barcode, i.due_at AS "dueAt", t.name AS "testName",
              t.sample_type AS "sampleType", p.full_name AS "patientName", p.mrn, b.name AS "branchName",
              -- An amendment in progress is not late: the patient already has a report.
              (i.due_at < now() AND NOT EXISTS (
                 SELECT 1 FROM reports r WHERE r.order_item_id = i.id AND r.released_at IS NOT NULL
              )) IS TRUE AS overdue
         FROM order_items i
         JOIN test_orders o ON o.id = i.order_id
         JOIN lab_tests t ON t.id = i.test_id
         JOIN patients p ON p.id = o.patient_id
         JOIN branches b ON b.id = o.branch_id
        WHERE ($1::int IS NULL OR o.branch_id = $1)
          AND CASE WHEN $2::item_status IS NULL THEN i.status NOT IN ('RELEASED', 'CANCELLED')
                   ELSE i.status = $2 END
        ORDER BY overdue DESC, i.updated_at DESC LIMIT 100`,
      [actor.branchId, query.status ?? null],
    ),
});

route({
  method: 'get',
  path: '/order-items/:id',
  tag: 'Diagnostics',
  summary: 'One test with every report version and its history',
  roles: ['LAB_TECH', 'PATHOLOGIST', 'DOCTOR', 'ADMIN'],
  params,
  handler: async ({ actor, params }) => {
    const item = await one(
      pool,
      `SELECT i.id, i.status, i.version, i.barcode, o.branch_id AS "branchId", t.name AS "testName",
              t.parameters, p.full_name AS "patientName", p.mrn
         FROM order_items i JOIN test_orders o ON o.id = i.order_id JOIN lab_tests t ON t.id = i.test_id
         JOIN patients p ON p.id = o.patient_id WHERE i.id = $1`,
      [params.id],
    );
    if (!item) throw notFound('Test');
    if (actor.branchId !== null && actor.branchId !== item.branchId) throw forbidden();
    await auditView(pool, actor, 'report.viewed', ['order_item', params.id], item.branchId);
    const reports = await many(
      pool,
      `SELECT r.version_no AS "versionNo", r.status, r.results, r.comments, r.review_note AS "reviewNote",
              r.amend_reason AS "amendReason", e.full_name AS "enteredBy", a.full_name AS "approvedBy",
              r.released_at AS "releasedAt"
         FROM reports r JOIN users e ON e.id = r.entered_by LEFT JOIN users a ON a.id = r.approved_by
        WHERE r.order_item_id = $1 ORDER BY r.version_no DESC`,
      [params.id],
    );
    const history = await many(
      pool,
      `SELECT l.action, l.created_at AS "at", u.full_name AS "by", l.details
         FROM audit_log l LEFT JOIN users u ON u.id = l.actor_id
        WHERE l.entity_type = 'order_item' AND l.entity_id = $1 AND l.action <> 'report.viewed' ORDER BY l.id`,
      [params.id],
    );
    return { ...item, reports, history };
  },
});

route({
  method: 'post',
  path: '/order-items/:id/collect',
  tag: 'Diagnostics',
  summary: 'Sample collected: assigns a barcode and due time',
  roles: ['LAB_TECH'],
  params,
  body: z.object({ version }),
  handler: ({ actor, params, body }) =>
    withTx(async (tx) => {
      const item = await lockItem(tx, actor, params.id, body.version, 'ORDERED');
      const { barcode } = await one(
        tx,
        `UPDATE order_items SET barcode = 'S' || nextval('sample_barcode_seq'), collected_at = now(),
                due_at = now() + make_interval(hours => $2) WHERE id = $1 RETURNING barcode`,
        [item.id, item.turnaroundHours],
      );
      await moveItem(tx, actor, item, 'SAMPLE_COLLECTED', 'sample_collected', { barcode });
      return { barcode };
    }),
});

route({
  method: 'post',
  path: '/order-items/:id/process',
  tag: 'Diagnostics',
  summary: 'Analysis started',
  roles: ['LAB_TECH'],
  params,
  body: z.object({ version }),
  handler: async ({ actor, params, body }) => {
    await withTx(async (tx) => {
      const item = await lockItem(tx, actor, params.id, body.version, 'SAMPLE_COLLECTED');
      await moveItem(tx, actor, item, 'IN_PROCESSING', 'processing_started');
    });
  },
});

route({
  method: 'post',
  path: '/order-items/:id/reject-sample',
  tag: 'Diagnostics',
  summary: 'Sample unusable: request a new one and tell the patient',
  roles: ['LAB_TECH', 'PATHOLOGIST'],
  params,
  body: z.object({ version, reason }),
  handler: async ({ actor, params, body }) => {
    await withTx(async (tx) => {
      const item = await lockItem(tx, actor, params.id, body.version, 'SAMPLE_COLLECTED', 'IN_PROCESSING');
      await tx.query(
        'UPDATE order_items SET barcode = NULL, collected_at = NULL, due_at = NULL WHERE id = $1',
        [item.id],
      );
      await moveItem(tx, actor, item, 'ORDERED', 'sample_rejected', {
        barcode: item.barcode,
        reason: body.reason,
      });
      await notify(
        tx,
        item.patientId,
        `We need a new sample for your ${item.testName}. Please visit the branch.`,
        `recollect:${item.id}:${item.version}`,
      );
    });
  },
});

route({
  method: 'post',
  path: '/order-items/:id/results',
  tag: 'Diagnostics',
  summary: 'Submit results for review; on a released test this is an amendment',
  roles: ['LAB_TECH', 'PATHOLOGIST'],
  params,
  body: z.object({
    version,
    values: z.record(z.string(), z.number().finite()),
    comments: z.string().trim().max(1000).optional(),
    amendReason: reason.optional(),
  }),
  handler: async ({ actor, params, body }) => {
    await withTx(async (tx) => {
      const item = await lockItem(tx, actor, params.id, body.version, 'IN_PROCESSING', 'RELEASED');
      const amending = item.status === 'RELEASED';
      if (amending && !body.amendReason)
        throw conflict('REASON_REQUIRED', 'Say why the released report is being amended.');
      const results = evaluate(item.parameters, body.values);
      await tx.query(
        `INSERT INTO reports (order_item_id, version_no, results, comments, entered_by, amend_reason)
         SELECT $1, COALESCE(MAX(version_no), 0) + 1, $2, $3, $4, $5 FROM reports WHERE order_item_id = $1`,
        [
          item.id,
          JSON.stringify(results),
          body.comments ?? null,
          actor.id,
          amending ? body.amendReason : null,
        ],
      );
      await moveItem(
        tx,
        actor,
        item,
        'AWAITING_REVIEW',
        amending ? 'amendment_submitted' : 'results_submitted',
      );
    });
  },
});

route({
  method: 'post',
  path: '/order-items/:id/approve',
  tag: 'Diagnostics',
  summary: 'Approve and release (never by the person who entered the results)',
  roles: ['PATHOLOGIST'],
  params,
  body: z.object({ version }),
  handler: async ({ actor, params, body }) => {
    await withTx(async (tx) => {
      const item = await lockItem(tx, actor, params.id, body.version, 'AWAITING_REVIEW');
      await tx.query(
        `UPDATE reports SET status = 'SUPERSEDED' WHERE order_item_id = $1 AND status = 'RELEASED'`,
        [item.id],
      );
      await tx.query(
        `UPDATE reports SET status = 'RELEASED', approved_by = $2, released_at = now()
          WHERE order_item_id = $1 AND status = 'SUBMITTED'`,
        [item.id, actor.id],
      );
      await moveItem(tx, actor, item, 'RELEASED', 'released');
      await notify(
        tx,
        item.patientId,
        `Your ${item.testName} report is ready. Sign in to view it.`,
        `ready:${item.id}:${item.version}`,
      );
    });
  },
});

route({
  method: 'post',
  path: '/order-items/:id/return',
  tag: 'Diagnostics',
  summary: 'Send results back to the laboratory',
  roles: ['PATHOLOGIST'],
  params,
  body: z.object({ version, note: reason }),
  handler: async ({ actor, params, body }) => {
    await withTx(async (tx) => {
      const item = await lockItem(tx, actor, params.id, body.version, 'AWAITING_REVIEW');
      await tx.query(
        `UPDATE reports SET status = 'RETURNED', review_note = $2 WHERE order_item_id = $1 AND status = 'SUBMITTED'`,
        [item.id, body.note],
      );
      // A rejected amendment leaves the previously released report in force.
      const released = await one(
        tx,
        `SELECT 1 FROM reports WHERE order_item_id = $1 AND status = 'RELEASED'`,
        [item.id],
      );
      await moveItem(tx, actor, item, released ? 'RELEASED' : 'IN_PROCESSING', 'returned', {
        note: body.note,
      });
    });
  },
});

route({
  method: 'post',
  path: '/order-items/:id/cancel',
  tag: 'Diagnostics',
  summary: 'Cancel a test before its sample is taken',
  roles: ['RECEPTIONIST', 'ADMIN'],
  params,
  body: z.object({ version, reason }),
  handler: async ({ actor, params, body }) => {
    await withTx(async (tx) => {
      const item = await lockItem(tx, actor, params.id, body.version, 'ORDERED');
      await voidCharges(tx, 'TEST', [item.id]);
      await moveItem(tx, actor, item, 'CANCELLED', 'cancelled', { reason: body.reason });
    });
  },
});

route({
  method: 'get',
  path: '/my/reports',
  tag: 'Diagnostics',
  summary: 'My tests; values appear only once released',
  roles: ['PATIENT'],
  handler: async ({ actor }) => {
    const rows = await many(
      pool,
      `SELECT i.id, t.name AS "testName", i.status, o.created_at AS "orderedAt", b.name AS "branchName",
              r.results, r.comments, r.released_at AS "releasedAt", r.version_no AS "versionNo",
              a.full_name AS "approvedBy"
         FROM order_items i
         JOIN test_orders o ON o.id = i.order_id
         JOIN lab_tests t ON t.id = i.test_id
         JOIN branches b ON b.id = o.branch_id
         LEFT JOIN reports r ON r.order_item_id = i.id AND r.status = 'RELEASED'
         LEFT JOIN users a ON a.id = r.approved_by
        WHERE o.patient_id = $1 AND i.status <> 'CANCELLED'
        ORDER BY o.created_at DESC`,
      [actor.patientId],
    );
    await auditView(pool, actor, 'report.viewed_by_patient', ['patient', actor.patientId!]);
    return rows;
  },
});
