import { describe, expect, it } from 'vitest';
import { many, pool } from '../src/db/pool.js';
import { ensureDemoData } from '../src/db/demo.js';

describe('demo top-up', () => {
  it('does not bring a cancelled session back', async () => {
    // The top-up only needs the directory it would normally have seeded itself.
    await pool.query(
      `INSERT INTO branches (code, name, address) VALUES ('DHN', 'Demo', 'x') ON CONFLICT DO NOTHING`,
    );
    const { id } = (
      await pool.query(
        `WITH u AS (
           INSERT INTO users (login, password_hash, full_name, role)
           VALUES ('dr.rahman@carequeue.test', 'x', 'Demo Doctor', 'DOCTOR') RETURNING id)
         INSERT INTO doctors (user_id, specialty, consultation_fee) SELECT id, 'General', 0 FROM u RETURNING id`,
      )
    ).rows[0];
    const sessions = () =>
      many(pool, 'SELECT id, status FROM clinic_sessions WHERE doctor_id = $1 ORDER BY starts_at', [id]);

    await ensureDemoData();
    const before = await sessions();
    await pool.query(`UPDATE clinic_sessions SET status = 'CANCELLED' WHERE id = $1`, [before[1].id]);
    await ensureDemoData();

    expect(await sessions()).toHaveLength(before.length);
  });
});
