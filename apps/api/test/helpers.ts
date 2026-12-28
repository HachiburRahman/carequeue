import request from 'supertest';
import { createApp } from '../src/app.js';
import { one, pool } from '../src/db/pool.js';
import { hashPassword } from '../src/lib/password.js';
import type { Role } from '../src/lib/route.js';

export const app = createApp();
const PASSWORD = 'Test@12345';
const passwordHash = await hashPassword(PASSWORD);
let counter = 0;
const unique = () => `${process.pid}${Date.now()}${++counter}`;

export async function branch() {
  const code = unique();
  return (await one(pool, `INSERT INTO branches (code, name, address) VALUES ($1, $1, 'x') RETURNING id`, [
    code,
  ]))!.id as number;
}

export async function signIn(login: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/login').send({ login, password: PASSWORD }).expect(200);
  return agent;
}

export async function user(role: Role, branchId: number | null = null) {
  const login = `u${unique()}@test.local`;
  const row = await one(
    pool,
    `INSERT INTO users (login, password_hash, full_name, role, branch_id) VALUES ($1, $2, $1, $3, $4) RETURNING id`,
    [login, passwordHash, role, branchId],
  );
  return { id: row!.id as string, agent: await signIn(login) };
}

export async function doctor(fee = 50_000) {
  const account = await user('DOCTOR');
  const row = await one(
    pool,
    `INSERT INTO doctors (user_id, specialty, consultation_fee) VALUES ($1, 'General', $2) RETURNING id`,
    [account.id, fee],
  );
  return { ...account, doctorId: row!.id as string };
}

export async function patient() {
  const account = await user('PATIENT');
  const row = await one(
    pool,
    `INSERT INTO patients (full_name, phone, dob, gender, user_id) VALUES ($1, $1, '1990-01-01', 'F', $2) RETURNING id`,
    [`p${unique()}`, account.id],
  );
  return { ...account, patientId: row!.id as string };
}

/** A session that is running "now", so check-in and calling are allowed. */
export async function session(doctorId: string, branchId: number, capacity = 10, offsetMinutes = 0) {
  const row = await one(
    pool,
    `INSERT INTO clinic_sessions (doctor_id, branch_id, starts_at, ends_at, slot_minutes, capacity)
     VALUES ($1, $2, now() + make_interval(mins => $4), now() + make_interval(mins => $4 + 60), 10, $3)
     RETURNING id`,
    [doctorId, branchId, capacity, offsetMinutes],
  );
  return row!.id as string;
}

/** One branch with the staff needed to run it. */
export async function clinic(capacity = 10) {
  const branchId = await branch();
  const doc = await doctor();
  const [reception, admin] = [await user('RECEPTIONIST', branchId), await user('ADMIN')];
  return {
    branchId,
    doctor: doc,
    reception,
    admin,
    sessionId: await session(doc.doctorId, branchId, capacity),
  };
}
