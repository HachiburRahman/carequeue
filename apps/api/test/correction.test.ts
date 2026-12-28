import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { many, one, pool } from '../src/db/pool.js';
import { clinic, patient, session } from './helpers.js';

const correct = async () =>
  pool.query(await readFile(new URL('../migrations/002_correct_old_records.sql', import.meta.url), 'utf8'));

async function arrived() {
  const c = await clinic();
  const p = await patient();
  const { body } = await p.agent.post('/api/appointments').send({ sessionId: c.sessionId }).expect(200);
  await c.reception.agent.post(`/api/appointments/${body.id}/check-in`).expect(200);
  return { ...c, p, appointmentId: body.id as string };
}

const state = (id: string) =>
  one(
    pool,
    `SELECT a.status, l.voided_at IS NOT NULL AS voided FROM appointments a
       LEFT JOIN invoice_lines l ON l.source_id = a.id WHERE a.id = $1`,
    [id],
  );

describe('correcting old records', () => {
  it('removes the charge from a skipped patient who was closed as a no-show, once', async () => {
    const { appointmentId, p } = await arrived();
    await pool.query(`UPDATE appointments SET status = 'NO_SHOW' WHERE id = $1`, [appointmentId]);

    await correct();
    await correct();

    expect(await state(appointmentId)).toEqual({ status: 'NEEDS_RESCHEDULE', voided: true });
    const notes = await many(pool, `SELECT 1 FROM notifications WHERE dedupe_key = $1`, [
      `corrected:${appointmentId}`,
    ]);
    expect(notes).toHaveLength(1);
    expect((await p.agent.get('/api/invoices')).body[0].due).toBe(0);
  });

  it('cancels a re-opened copy of a cancelled session and nothing else', async () => {
    const c = await clinic();
    const offset = 24 * 60;
    const original = await session(c.doctor.doctorId, c.branchId, 10, offset);
    await pool.query(`UPDATE clinic_sessions SET status = 'CANCELLED', note = 'Away' WHERE id = $1`, [
      original,
    ]);
    const { id: copy } = (await one(
      pool,
      `INSERT INTO clinic_sessions (doctor_id, branch_id, starts_at, ends_at, slot_minutes, capacity)
       SELECT doctor_id, branch_id, starts_at, ends_at, slot_minutes, capacity
         FROM clinic_sessions WHERE id = $1 RETURNING id`,
      [original],
    ))!;
    const p = await patient();
    const { body } = await p.agent.post('/api/appointments').send({ sessionId: copy }).expect(200);

    await correct();

    const status = async (id: string) =>
      (await one(pool, 'SELECT status FROM clinic_sessions WHERE id = $1', [id]))!.status;
    expect(await status(copy)).toBe('CANCELLED');
    expect(await status(c.sessionId)).toBe('SCHEDULED');
    expect((await state(body.id))!.status).toBe('NEEDS_RESCHEDULE');
  });
});
