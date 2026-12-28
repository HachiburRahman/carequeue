import { z } from 'zod';
import { config } from '../../config.js';
import { many, pool } from '../../db/pool.js';
import { route } from '../../lib/route.js';

route({
  method: 'get',
  path: '/dashboard',
  tag: 'Management',
  summary: 'Branch performance for a date range (defaults to today)',
  roles: ['ADMIN'],
  query: z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() }),
  handler: ({ query }) =>
    many(
      pool,
      `WITH range AS (
         SELECT COALESCE($2::date, (now() AT TIME ZONE $1)::date) AS d1,
                COALESCE($3::date, (now() AT TIME ZONE $1)::date) AS d2
       )
       SELECT b.id AS "branchId", b.name AS "branchName", ap.*, lab.*, money.*, owed.*
         FROM branches b CROSS JOIN range
         CROSS JOIN LATERAL (
           SELECT COUNT(*) FILTER (WHERE a.status <> 'CANCELLED') AS appointments,
                  COUNT(*) FILTER (WHERE a.status = 'COMPLETED') AS completed,
                  COUNT(*) FILTER (WHERE a.status = 'CHECKED_IN') AS waiting,
                  COUNT(*) FILTER (WHERE a.status = 'NO_SHOW') AS "noShows",
                  COUNT(*) FILTER (WHERE a.status = 'NEEDS_RESCHEDULE') AS "toRebook",
                  ROUND(AVG(EXTRACT(EPOCH FROM a.called_at - a.checked_in_at) / 60))::int AS "avgWaitMinutes"
             FROM appointments a JOIN clinic_sessions s ON s.id = a.session_id
            WHERE s.branch_id = b.id AND (s.starts_at AT TIME ZONE $1)::date BETWEEN range.d1 AND range.d2
         ) ap
         CROSS JOIN LATERAL (
           SELECT COUNT(*) FILTER (WHERE i.status <> 'CANCELLED' AND rel.first_at IS NULL) AS "testsPending",
                  COUNT(*) FILTER (WHERE i.status <> 'CANCELLED' AND rel.first_at IS NULL AND i.due_at < now())
                    AS "testsOverdue",
                  COUNT(*) FILTER (WHERE (rel.first_at AT TIME ZONE $1)::date BETWEEN range.d1 AND range.d2)
                    AS "testsReleased"
             FROM order_items i JOIN test_orders o ON o.id = i.order_id
            CROSS JOIN LATERAL (
              -- Amendments keep the date the patient first got a report.
              SELECT MIN(released_at) AS first_at FROM reports WHERE order_item_id = i.id
            ) rel
            WHERE o.branch_id = b.id
         ) lab
         CROSS JOIN LATERAL (
           SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'PAYMENT'), 0)::int AS collected,
                  COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'REFUND'), 0)::int AS refunded
             FROM payments p JOIN invoices i ON i.id = p.invoice_id
            WHERE i.branch_id = b.id AND (p.created_at AT TIME ZONE $1)::date BETWEEN range.d1 AND range.d2
         ) money
         CROSS JOIN LATERAL (
           SELECT COALESCE(SUM(bal.due) FILTER (WHERE bal.due > 0), 0)::int AS outstanding
             FROM invoices i JOIN invoice_balances bal ON bal.invoice_id = i.id WHERE i.branch_id = b.id
         ) owed
        ORDER BY b.name`,
      [config.timezone, query.from ?? null, query.to ?? null],
    ),
});

route({
  method: 'get',
  path: '/audit',
  tag: 'Management',
  summary: 'Who did what, when (append-only)',
  roles: ['ADMIN'],
  query: z.object({
    action: z.string().max(60).optional(),
    entityId: z.string().max(60).optional(),
    before: z.coerce.number().int().optional(),
  }),
  handler: ({ query }) =>
    many(
      pool,
      `SELECT l.id, l.action, l.entity_type AS "entityType", l.entity_id AS "entityId", l.details,
              l.created_at AS "at", u.full_name AS "by", u.role, b.name AS branch
         FROM audit_log l
         LEFT JOIN users u ON u.id = l.actor_id
         LEFT JOIN branches b ON b.id = l.branch_id
        WHERE ($1::text IS NULL OR l.action LIKE $1 || '%')
          AND ($2::text IS NULL OR l.entity_id = $2)
          AND ($3::bigint IS NULL OR l.id < $3)
        ORDER BY l.id DESC LIMIT 100`,
      [query.action ?? null, query.entityId ?? null, query.before ?? null],
    ),
});
