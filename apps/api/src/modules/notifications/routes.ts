import { z } from 'zod';
import { many, pool } from '../../db/pool.js';
import { route } from '../../lib/route.js';

route({
  method: 'get',
  path: '/notifications',
  tag: 'Notifications',
  summary: 'My latest notifications',
  roles: ['PATIENT'],
  handler: ({ actor }) =>
    many(
      pool,
      `SELECT id, message, created_at AS "createdAt", read_at AS "readAt"
         FROM notifications WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 30`,
      [actor.patientId],
    ),
});

route({
  method: 'post',
  path: '/notifications/read',
  tag: 'Notifications',
  summary: 'Mark all my notifications as read',
  roles: ['PATIENT'],
  body: z.object({}).optional(),
  handler: async ({ actor }) => {
    await pool.query('UPDATE notifications SET read_at = now() WHERE patient_id = $1 AND read_at IS NULL', [
      actor.patientId,
    ]);
  },
});
