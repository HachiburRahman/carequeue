import { describe, expect, it } from 'vitest';
import { many, pool } from '../src/db/pool.js';
import { clinic, patient, session } from './helpers.js';

const live = (sessionId: string) =>
  many(
    pool,
    `SELECT serial_no, patient_id FROM appointments WHERE session_id = $1 AND status <> 'CANCELLED'`,
    [sessionId],
  );

describe('booking under concurrency', () => {
  it('never sells more slots than exist, and never the same serial twice', async () => {
    const c = await clinic(5);
    const people = await Promise.all(Array.from({ length: 12 }, patient));

    const results = await Promise.all(
      people.map((p) => p.agent.post('/api/appointments').send({ sessionId: c.sessionId })),
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(results.filter((r) => r.body.error?.code === 'SESSION_FULL')).toHaveLength(7);
    expect((await live(c.sessionId)).map((r) => r.serial_no).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('gives a contested slot to exactly one patient', async () => {
    const c = await clinic();
    const people = await Promise.all(Array.from({ length: 6 }, patient));

    const results = await Promise.all(
      people.map((p) => p.agent.post('/api/appointments').send({ sessionId: c.sessionId, serialNo: 3 })),
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(new Set(results.filter((r) => r.status !== 200).map((r) => r.body.error.code))).toEqual(
      new Set(['SLOT_TAKEN']),
    );
  });

  it('books once when the same request is sent twice (double click, retry)', async () => {
    const c = await clinic();
    const p = await patient();
    const send = () =>
      p.agent.post('/api/appointments').set('Idempotency-Key', 'retry-1').send({ sessionId: c.sessionId });

    const [first, second] = await Promise.all([send(), send()]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.body.id).toBe(first.body.id);
    expect(await live(c.sessionId)).toHaveLength(1);
  });

  it('rejects a reused idempotency key for a different request', async () => {
    const c = await clinic();
    const p = await patient();
    const post = (serialNo: number) =>
      p.agent
        .post('/api/appointments')
        .set('Idempotency-Key', 'k')
        .send({ sessionId: c.sessionId, serialNo });
    await post(1).expect(200);
    const res = await post(2).expect(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('keeps the original appointment when rescheduling fails halfway', async () => {
    const c = await clinic();
    const full = await session(c.doctor.doctorId, c.branchId, 1, 180);
    const [mine, other] = [await patient(), await patient()];
    await other.agent.post('/api/appointments').send({ sessionId: full }).expect(200);
    const booked = await mine.agent.post('/api/appointments').send({ sessionId: c.sessionId }).expect(200);

    // The old slot is cancelled first inside the transaction; the new booking then fails.
    const res = await mine.agent
      .post(`/api/appointments/${booked.body.id}/reschedule`)
      .send({ sessionId: full })
      .expect(409);

    expect(res.body.error.code).toBe('SESSION_FULL');
    expect(await live(c.sessionId)).toEqual([{ serial_no: 1, patient_id: mine.patientId }]);
  });

  it('does not let a doctor be scheduled in two places at once', async () => {
    const c = await clinic();
    const other = await clinic();
    const res = await c.admin.agent
      .post('/api/sessions')
      .send({
        doctorId: c.doctor.doctorId,
        branchId: other.branchId,
        startsAt: new Date(Date.now() + 600_000).toISOString(),
        endsAt: new Date(Date.now() + 2_400_000).toISOString(),
        slotMinutes: 10,
      })
      .expect(409);
    expect(res.body.error.code).toBe('DOCTOR_OVERLAP');
  });
});
