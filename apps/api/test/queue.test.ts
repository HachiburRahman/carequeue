import { describe, expect, it } from 'vitest';
import { many, one, pool } from '../src/db/pool.js';
import { closeFinishedSessions } from '../src/jobs.js';
import { dispatchOutbox } from '../src/modules/notifications/service.js';
import { clinic, patient } from './helpers.js';

async function waitingRoom(size = 3) {
  const c = await clinic();
  const people = [];
  for (let i = 0; i < size; i++) {
    const p = await patient();
    const res = await p.agent.post('/api/appointments').send({ sessionId: c.sessionId }).expect(200);
    await c.reception.agent.post(`/api/appointments/${res.body.id}/check-in`).expect(200);
    people.push({ ...p, appointmentId: res.body.id as string });
  }
  return { ...c, people };
}

const mine = async (p: Awaited<ReturnType<typeof patient>>) =>
  (await p.agent.get('/api/appointments/mine').expect(200)).body[0];

describe('live queue', () => {
  it('calls only one patient even if two people press "call next" together', async () => {
    const c = await waitingRoom();
    const results = await Promise.all([
      c.doctor.agent.post(`/api/sessions/${c.sessionId}/call-next`),
      c.reception.agent.post(`/api/sessions/${c.sessionId}/call-next`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const inRoom = await many(
      pool,
      `SELECT 1 FROM appointments WHERE session_id = $1 AND status = 'IN_CONSULTATION'`,
      [c.sessionId],
    );
    expect(inRoom).toHaveLength(1);
  });

  it('tells each patient how many are ahead and puts a skipped patient at the back', async () => {
    const c = await waitingRoom();
    const [first, second, third] = c.people;
    expect((await mine(third)).peopleAhead).toBe(2);

    await c.doctor.agent.post(`/api/sessions/${c.sessionId}/call-next`).expect(200);
    await c.doctor.agent.post(`/api/appointments/${first.appointmentId}/skip`).expect(200);
    await c.reception.agent.post(`/api/appointments/${first.appointmentId}/requeue`).expect(200);

    expect((await mine(second)).peopleAhead).toBe(0);
    expect((await mine(first)).peopleAhead).toBe(2);
    const next = await c.doctor.agent.post(`/api/sessions/${c.sessionId}/call-next`).expect(200);
    expect(next.body.id).toBe(second.appointmentId);
  });

  it('cancelling a session flags, un-bills and notifies every affected patient', async () => {
    const c = await waitingRoom();
    await c.doctor.agent
      .post(`/api/sessions/${c.sessionId}/cancel`)
      .send({ reason: 'Emergency surgery', version: 1 })
      .expect(200);

    const p = c.people[0];
    expect((await mine(p)).status).toBe('NEEDS_RESCHEDULE');
    const [invoice] = (await p.agent.get('/api/invoices').expect(200)).body;
    expect(invoice.due).toBe(0);
    const notes = (await p.agent.get('/api/notifications').expect(200)).body;
    expect(notes[0].message).toContain('is cancelled');
  });

  it('rejects a schedule change made from stale data', async () => {
    const c = await clinic();
    const delay = (delayMinutes: number) =>
      c.doctor.agent
        .post(`/api/sessions/${c.sessionId}/delay`)
        .send({ delayMinutes, reason: 'Running late', version: 1 });
    await delay(15).expect(200);
    const res = await delay(45).expect(409);
    expect(res.body.error.code).toBe('STALE_VERSION');
  });

  it('closes finished sessions without charging people who were never seen', async () => {
    const c = await waitingRoom(1);
    await pool.query(
      `UPDATE clinic_sessions SET starts_at = now() - interval '6 hours', ends_at = now() - interval '5 hours' WHERE id = $1`,
      [c.sessionId],
    );
    await closeFinishedSessions();
    expect((await mine(c.people[0])).status).toBe('NEEDS_RESCHEDULE');
    expect((await c.people[0].agent.get('/api/invoices')).body[0].due).toBe(0);
  });
});

describe('skipped patients', () => {
  it('are not charged if the session closes before they return', async () => {
    const c = await waitingRoom(1);
    const [p] = c.people;
    await c.doctor.agent.post(`/api/sessions/${c.sessionId}/call-next`).expect(200);
    await c.doctor.agent.post(`/api/appointments/${p.appointmentId}/skip`).expect(200);
    await pool.query(
      `UPDATE clinic_sessions SET starts_at = now() - interval '6 hours', ends_at = now() - interval '5 hours' WHERE id = $1`,
      [c.sessionId],
    );
    await closeFinishedSessions();
    expect((await mine(p)).status).toBe('NEEDS_RESCHEDULE');
    expect((await p.agent.get('/api/invoices')).body[0].due).toBe(0);
  });

  it('are told again when called after returning', async () => {
    const c = await waitingRoom(1);
    const [p] = c.people;
    const callNext = () => c.doctor.agent.post(`/api/sessions/${c.sessionId}/call-next`).expect(200);
    await callNext();
    await c.doctor.agent.post(`/api/appointments/${p.appointmentId}/skip`).expect(200);
    await c.reception.agent.post(`/api/appointments/${p.appointmentId}/requeue`).expect(200);
    await callNext();
    const notes = (await p.agent.get('/api/notifications').expect(200)).body;
    expect(notes.filter((n: { message: string }) => n.message.startsWith('It is your turn'))).toHaveLength(2);
  });
});

describe('notification outbox', () => {
  it('retries a failed delivery later and never loses the message', async () => {
    await pool.query(`UPDATE notifications SET delivery_status = 'SENT'`);
    const c = await clinic();
    const p = await patient();
    await p.agent.post('/api/appointments').send({ sessionId: c.sessionId }).expect(200);
    const status = () =>
      one(pool, 'SELECT delivery_status, attempts FROM notifications WHERE patient_id = $1', [p.patientId]);

    await dispatchOutbox(async () => {
      throw new Error('gateway down');
    });
    expect(await status()).toEqual({ delivery_status: 'PENDING', attempts: 1 });
    expect(await dispatchOutbox()).toBe(0); // backing off

    await pool.query('UPDATE notifications SET next_attempt_at = now() WHERE patient_id = $1', [p.patientId]);
    await dispatchOutbox(async () => {});
    expect(await status()).toEqual({ delivery_status: 'SENT', attempts: 2 });
  });
});
