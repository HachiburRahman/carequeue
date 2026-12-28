import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { one, pool } from '../src/db/pool.js';
import { publish, bus, startListener, stopListener } from '../src/lib/events.js';
import { withTx } from '../src/db/pool.js';
import { isRelevant } from '../src/modules/realtime/sse.js';
import { app, branch, clinic, patient, user } from './helpers.js';

/** A 500.00 consultation invoice. */
async function invoice() {
  const c = await clinic();
  const p = await patient();
  const booked = await p.agent.post('/api/appointments').send({ sessionId: c.sessionId }).expect(200);
  await c.reception.agent.post(`/api/appointments/${booked.body.id}/check-in`).expect(200);
  const id = (await p.agent.get('/api/invoices').expect(200)).body[0].id as string;
  const pay = (amount: number, key: string, kind = 'payments', actor = c.reception) =>
    actor.agent
      .post(`/api/invoices/${id}/${kind}`)
      .set('Idempotency-Key', key)
      .send({ amount, method: 'CASH', reason: 'test reason' });
  return { ...c, p, id, pay };
}

describe('money', () => {
  it('cannot be over-collected by two cashiers at once', async () => {
    const i = await invoice();
    const results = await Promise.all([i.pay(30_000, 'a'), i.pay(30_000, 'b')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await i.p.agent.get(`/api/invoices/${i.id}`)).body).toMatchObject({ paid: 30_000, due: 20_000 });
  });

  it('records a retried payment once', async () => {
    const i = await invoice();
    await i.pay(20_000, 'same').expect(200);
    const again = await i.pay(20_000, 'same').expect(200);
    expect(again.body.payments).toHaveLength(1);
  });

  it('limits discounts and refunds by role', async () => {
    const i = await invoice();
    const discount = (actor: typeof i.reception, amount: number) =>
      actor.agent.post(`/api/invoices/${i.id}/discount`).send({ amount, reason: 'Senior citizen' });
    await discount(i.reception, 20_000).expect(403);
    await discount(i.admin, 20_000).expect(200);
    await i.pay(30_000, 'full').expect(200);
    await i.pay(10_000, 'r1', 'refunds').expect(403);
    await i.pay(40_000, 'r2', 'refunds', i.admin).expect(409);
    const res = await i.pay(10_000, 'r3', 'refunds', i.admin).expect(200);
    expect(res.body).toMatchObject({ paid: 20_000, due: 10_000 });
    await expect(pool.query('UPDATE payments SET amount = 1 WHERE invoice_id = $1', [i.id])).rejects.toThrow(
      'append-only',
    );
  });
});

describe('access control', () => {
  it('lets relatives who share a phone each activate their own login', async () => {
    const c = await clinic();
    const phone = `01${String(Date.now()).slice(-9)}`;
    const password = 'Family@12345';
    const activate = async (fullName: string) => {
      const registered = await c.reception.agent
        .post('/api/patients')
        .send({ fullName, phone, dob: '1990-01-01', gender: 'F' })
        .expect(200);
      const issued = await c.reception.agent
        .post(`/api/patients/${registered.body.id}/activation-code`)
        .expect(200);
      const agent = request.agent(app);
      await agent.post('/api/auth/activate').send({ phone, code: issued.body.code, password }).expect(200);
      return { agent, ...(registered.body as { id: string; mrn: string }) };
    };

    await activate('Mother Shared');
    const child = await activate('Child Shared');

    const signedIn = request.agent(app);
    await signedIn.post('/api/auth/login').send({ login: child.mrn, password }).expect(200);
    expect((await signedIn.get('/api/auth/me')).body.patientId).toBe(child.id);
    const notes = (await child.agent.get('/api/notifications').expect(200)).body;
    expect(notes[0].message).toContain(child.mrn);
  });

  it('answers 404, not 500, for a record that does not exist', async () => {
    const c = await clinic();
    await c.admin.agent
      .post('/api/appointments')
      .send({ sessionId: c.sessionId, patientId: '00000000-0000-4000-8000-000000000000' })
      .expect(404);
  });

  it('requires a session', async () => {
    await request(app).get('/api/appointments/mine').expect(401);
  });

  it('keeps one patient out of another patient’s records', async () => {
    const i = await invoice();
    const stranger = await patient();
    await stranger.agent.get(`/api/invoices/${i.id}`).expect(403);
    await stranger.agent.get(`/api/patients/${i.p.patientId}`).expect(403);
    await stranger.agent
      .post('/api/appointments')
      .send({ sessionId: i.sessionId, patientId: i.p.patientId })
      .expect(403);
    const theirs = (await one(pool, 'SELECT id FROM appointments WHERE patient_id = $1', [i.p.patientId]))!;
    await stranger.agent
      .post(`/api/appointments/${theirs.id}/cancel`)
      .send({ reason: 'not mine' })
      .expect(403);
  });

  it('keeps reception inside its own branch', async () => {
    const i = await invoice();
    const outsider = await user('RECEPTIONIST', await branch());
    await outsider.agent.get(`/api/invoices/${i.id}`).expect(403);
    await outsider.agent.get(`/api/sessions/${i.sessionId}/queue`).expect(403);
  });

  it('rejects cross-site writes', async () => {
    const p = await patient();
    await p.agent.post('/api/auth/logout').set('Origin', 'https://evil.example').expect(403);
  });

  it('signing out revokes the session on the server', async () => {
    const p = await patient();
    const cookie = (await p.agent.get('/api/auth/me').expect(200)).request.cookies;
    await p.agent.post('/api/auth/logout').expect(200);
    await request(app).get('/api/auth/me').set('Cookie', cookie).expect(401);
  });

  it('activates an account only with the desk-issued code, and locks after repeated guesses', async () => {
    const reception = await user('RECEPTIONIST', await branch());
    const register = async (phone: string) => {
      const res = await reception.agent
        .post('/api/patients')
        .send({ fullName: 'Test Person', phone, dob: '1980-01-01', gender: 'M' })
        .expect(200);
      return (await reception.agent.post(`/api/patients/${res.body.id}/activation-code`).expect(200)).body
        .code;
    };
    const activate = (phone: string, code: string) =>
      request(app).post('/api/auth/activate').send({ phone, code, password: 'Secret@123' });

    await activate('01800000001', await register('01800000001')).expect(200);

    const code: string = await register('01800000002');
    const wrong = `${code.slice(0, -8)}ZZZZZZZZ`;
    for (let i = 0; i < 5; i++) await activate('01800000002', wrong).expect(400);
    await activate('01800000002', code).expect(400);
  });

  it('counts a wrong code against one relative only', async () => {
    const reception = await user('RECEPTIONIST', await branch());
    const phone = '01800000003';
    const issue = async (fullName: string): Promise<string> => {
      const res = await reception.agent
        .post('/api/patients')
        .send({ fullName, phone, dob: '1980-01-01', gender: 'M' })
        .expect(200);
      return (await reception.agent.post(`/api/patients/${res.body.id}/activation-code`).expect(200)).body
        .code;
    };
    const activate = (code: string) =>
      request(app).post('/api/auth/activate').send({ phone, code, password: 'Secret@123' });
    const [first, second] = [await issue('First Relative'), await issue('Second Relative')];

    for (let i = 0; i < 5; i++) await activate(`${first.slice(0, -8)}ZZZZZZZZ`).expect(400);

    await activate(first).expect(400);
    // Typed without the dash and in lower case, as people do.
    await activate(second.replace('-', '').toLowerCase()).expect(200);
  });
});

describe('real-time events', () => {
  it('announces a change only if its transaction commits', async () => {
    await startListener();
    const seen: string[] = [];
    const listen = (e: { sessionId?: string }) => seen.push(e.sessionId!);
    bus.on('event', listen);
    await withTx(async (tx) => {
      await publish(tx, { type: 'queue', sessionId: 'rolled-back' });
      throw new Error('fail');
    }).catch(() => {});
    await withTx((tx) => publish(tx, { type: 'queue', sessionId: 'committed' }));
    await expect.poll(() => seen).toEqual(['committed']);
    bus.off('event', listen);
    await stopListener();
  });

  it('does not tell a patient about other people', () => {
    const me = {
      id: 'u',
      role: 'PATIENT',
      name: '',
      branchId: null,
      patientId: 'me',
      doctorId: null,
    } as const;
    const sessions = new Set(['s1']);
    expect(isRelevant(me, { type: 'billing', patientId: 'other' }, sessions)).toBe(false);
    expect(isRelevant(me, { type: 'queue', sessionId: 's2' }, sessions)).toBe(false);
    expect(isRelevant(me, { type: 'queue', sessionId: 's1' }, sessions)).toBe(true);
  });
});

describe('audit trail', () => {
  it('records a sensitive read once, however often the screen refreshes', async () => {
    const reception = await user('RECEPTIONIST', await branch());
    const p = await patient();
    await reception.agent.get(`/api/patients/${p.patientId}`).expect(200);
    await reception.agent.get(`/api/patients/${p.patientId}`).expect(200);
    const rows = await pool.query(
      `SELECT 1 FROM audit_log WHERE action = 'patient.viewed' AND entity_id = $1`,
      [p.patientId],
    );
    expect(rows.rowCount).toBe(1);
  });
});
