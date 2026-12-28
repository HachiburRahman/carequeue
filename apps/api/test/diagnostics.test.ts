import { beforeAll, describe, expect, it } from 'vitest';
import { one, pool } from '../src/db/pool.js';
import { branch, patient, user } from './helpers.js';

let testId: number;
beforeAll(async () => {
  testId = (await one(
    pool,
    `INSERT INTO lab_tests (code, name, sample_type, price, turnaround_hours, parameters)
     VALUES ('GLU', 'Glucose', 'Blood', 25000, 4, '[{"name":"Glucose","unit":"mmol/L","low":3.9,"high":5.6}]')
     RETURNING id`,
  ))!.id;
});

async function order() {
  const branchId = await branch();
  const [reception, tech, pathologist, p] = [
    await user('RECEPTIONIST', branchId),
    await user('LAB_TECH', branchId),
    await user('PATHOLOGIST'),
    await patient(),
  ];
  const res = await reception.agent
    .post('/api/test-orders')
    .send({ patientId: p.patientId, testIds: [testId] })
    .expect(200);
  const { id } = (await one(pool, 'SELECT id FROM order_items WHERE order_id = $1', [res.body.orderId]))!;
  const url = `/api/order-items/${id}`;
  const view = async () => (await p.agent.get('/api/my/reports').expect(200)).body[0];
  return { branchId, reception, tech, pathologist, p, id, url, view };
}

async function upToReview() {
  const o = await order();
  await o.tech.agent.post(`${o.url}/collect`).send({ version: 1 }).expect(200);
  await o.tech.agent.post(`${o.url}/process`).send({ version: 2 }).expect(200);
  await o.tech.agent
    .post(`${o.url}/results`)
    .send({ version: 3, values: { Glucose: 7.1 } })
    .expect(200);
  return o;
}

describe('diagnostic workflow', () => {
  it('shows values to the patient only after a second person approves them', async () => {
    const o = await upToReview();
    expect((await o.view()).results).toBeNull();

    await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 4 }).expect(200);

    const report = await o.view();
    expect(report.results[0]).toMatchObject({ value: 7.1, flag: 'HIGH' });
  });

  it('refuses approval by the person who entered the results', async () => {
    const o = await order();
    await o.tech.agent.post(`${o.url}/collect`).send({ version: 1 }).expect(200);
    await o.tech.agent.post(`${o.url}/process`).send({ version: 2 }).expect(200);
    await o.pathologist.agent
      .post(`${o.url}/results`)
      .send({ version: 3, values: { Glucose: 5 } })
      .expect(200);

    const res = await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 4 }).expect(409);
    expect(res.body.error.code).toBe('FOUR_EYES');
    expect((await o.view()).results).toBeNull();
  });

  it('does not let two technicians overwrite each other', async () => {
    const o = await order();
    const results = await Promise.all(
      [1, 2].map(() => o.tech.agent.post(`${o.url}/collect`).send({ version: 1 })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('cannot skip steps or accept incomplete results', async () => {
    const o = await order();
    await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 1 }).expect(409);
    await o.tech.agent.post(`${o.url}/collect`).send({ version: 1 }).expect(200);
    await o.tech.agent.post(`${o.url}/process`).send({ version: 2 }).expect(200);
    await o.tech.agent.post(`${o.url}/results`).send({ version: 3, values: {} }).expect(400);
  });

  it('amends a released report as a new version, keeping the old one until approval', async () => {
    const o = await upToReview();
    await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 4 }).expect(200);
    await o.tech.agent
      .post(`${o.url}/results`)
      .send({ version: 5, values: { Glucose: 5.1 } })
      .expect(409);
    await o.tech.agent
      .post(`${o.url}/results`)
      .send({ version: 5, values: { Glucose: 5.1 }, amendReason: 'Transcription error' })
      .expect(200);
    expect((await o.view()).results[0].value).toBe(7.1);

    await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 6 }).expect(200);

    expect(await o.view()).toMatchObject({ versionNo: 2, results: [{ value: 5.1 }] });
    const detail = await o.pathologist.agent.get(o.url).expect(200);
    expect(detail.body.reports.map((r: { status: string }) => r.status)).toEqual(['RELEASED', 'SUPERSEDED']);
  });

  it('does not count an amendment in progress as late, or release it twice', async () => {
    const o = await upToReview();
    await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 4 }).expect(200);
    await o.tech.agent
      .post(`${o.url}/results`)
      .send({ version: 5, values: { Glucose: 5.1 }, amendReason: 'Transcription error' })
      .expect(200);
    await pool.query(`UPDATE order_items SET due_at = now() - interval '1 day' WHERE id = $1`, [o.id]);

    const worklist = (await o.tech.agent.get('/api/lab/worklist').expect(200)).body;
    expect(worklist).toMatchObject([{ id: o.id, overdue: false }]);

    const admin = await user('ADMIN');
    const counts = async (query = '') => {
      const rows = (await admin.agent.get(`/api/dashboard${query}`).expect(200)).body;
      return rows.find((b: { branchId: number }) => b.branchId === o.branchId);
    };
    expect(await counts()).toMatchObject({ testsPending: 0, testsOverdue: 0, testsReleased: 1 });

    // Approving the amendment tomorrow must not make it a second release.
    await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 6 }).expect(200);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(await counts(`?from=${tomorrow}&to=${tomorrow}`)).toMatchObject({ testsReleased: 0 });
  });

  it('protects released reports and the audit trail even from direct SQL', async () => {
    const o = await upToReview();
    await o.pathologist.agent.post(`${o.url}/approve`).send({ version: 4 }).expect(200);
    await expect(
      pool.query(`UPDATE reports SET results = '[]' WHERE order_item_id = $1`, [o.id]),
    ).rejects.toThrow('immutable');
    await expect(pool.query('DELETE FROM audit_log WHERE entity_id = $1', [o.id])).rejects.toThrow(
      'append-only',
    );
  });

  it('keeps laboratory work inside its branch', async () => {
    const o = await order();
    const outsider = await user('LAB_TECH', await branch());
    await outsider.agent.post(`${o.url}/collect`).send({ version: 1 }).expect(403);
    await outsider.agent.get(o.url).expect(403);
  });
});
