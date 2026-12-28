/** Fictional sample data. Everything here is invented; none of it describes real people. */
import { config } from '../config.js';
import { hashPassword } from '../lib/password.js';
import type { Actor } from '../lib/route.js';
import { createInvoice } from '../modules/billing/service.js';
import { book, checkIn } from '../modules/queue/service.js';
import { many, one, pool, withTx } from './pool.js';

const branches = [
  ['DHN', 'Dhanmondi', 'House 12, Road 5, Dhanmondi, Dhaka'],
  ['UTT', 'Uttara', 'Plot 8, Sector 7, Uttara, Dhaka'],
];

// login, name, role, branch code
const staff: [string, string, string, string | null][] = [
  ['admin@carequeue.test', 'Farhana Akter', 'ADMIN', null],
  ['reception.dhanmondi@carequeue.test', 'Sabbir Hossain', 'RECEPTIONIST', 'DHN'],
  ['reception.uttara@carequeue.test', 'Mitu Das', 'RECEPTIONIST', 'UTT'],
  ['lab.dhanmondi@carequeue.test', 'Rakib Hasan', 'LAB_TECH', 'DHN'],
  ['lab.uttara@carequeue.test', 'Sumaiya Islam', 'LAB_TECH', 'UTT'],
  ['pathologist@carequeue.test', 'Dr. Nusrat Jahan', 'PATHOLOGIST', null],
  ['dr.rahman@carequeue.test', 'Dr. Anisur Rahman', 'DOCTOR', null],
  ['dr.sultana@carequeue.test', 'Dr. Razia Sultana', 'DOCTOR', null],
  ['dr.karim@carequeue.test', 'Dr. Imran Karim', 'DOCTOR', null],
];

// login, specialty, fee (paisa), branch, start, end, minutes per patient
const doctors = [
  ['dr.rahman@carequeue.test', 'Internal Medicine', 80000, 'DHN', '09:00', '23:00', 15],
  ['dr.sultana@carequeue.test', 'Gynaecology', 100000, 'UTT', '10:00', '22:00', 20],
  ['dr.karim@carequeue.test', 'Cardiology', 120000, 'DHN', '08:00', '20:00', 20],
] as const;

const tests = [
  [
    'CBC',
    'Complete Blood Count',
    'Blood',
    60000,
    6,
    [
      { name: 'Haemoglobin', unit: 'g/dL', low: 12, high: 17 },
      { name: 'WBC', unit: '10^3/uL', low: 4, high: 11 },
      { name: 'Platelets', unit: '10^3/uL', low: 150, high: 450 },
    ],
  ],
  [
    'FBS',
    'Fasting Blood Sugar',
    'Blood',
    25000,
    4,
    [{ name: 'Glucose', unit: 'mmol/L', low: 3.9, high: 5.6 }],
  ],
  [
    'LIPID',
    'Lipid Profile',
    'Blood',
    120000,
    24,
    [
      { name: 'Total cholesterol', unit: 'mg/dL', low: 0, high: 200 },
      { name: 'HDL', unit: 'mg/dL', low: 40, high: 100 },
      { name: 'LDL', unit: 'mg/dL', low: 0, high: 130 },
      { name: 'Triglycerides', unit: 'mg/dL', low: 0, high: 150 },
    ],
  ],
  [
    'TSH',
    'Thyroid Stimulating Hormone',
    'Blood',
    90000,
    24,
    [{ name: 'TSH', unit: 'mIU/L', low: 0.4, high: 4 }],
  ],
] as const;

const patients = [
  ['Nadia Chowdhury', '01700000001', '1992-04-11', 'F'],
  ['Tanvir Ahmed', '01700000002', '1985-09-23', 'M'],
  ['Ayesha Siddika', '01700000003', '2001-01-05', 'F'],
  ['Mahmud Ali', '01700000004', '1960-07-30', 'M'],
  ['Shirin Begum', '01700000005', '1974-12-02', 'F'],
] as const;

async function seedDirectory() {
  if (await one(pool, 'SELECT 1 FROM branches LIMIT 1')) return false;
  const passwordHash = await hashPassword(config.seedPassword);
  await withTx(async (tx) => {
    for (const b of branches)
      await tx.query('INSERT INTO branches (code, name, address) VALUES ($1, $2, $3)', b);
    for (const [login, name, role, branch] of staff) {
      await tx.query(
        `INSERT INTO users (login, password_hash, full_name, role, branch_id)
         VALUES ($1, $2, $3, $4, (SELECT id FROM branches WHERE code = $5))`,
        [login, passwordHash, name, role, branch],
      );
    }
    for (const [login, specialty, fee] of doctors) {
      await tx.query(
        `INSERT INTO doctors (user_id, specialty, consultation_fee)
         SELECT id, $2, $3 FROM users WHERE login = $1`,
        [login, specialty, fee],
      );
    }
    for (const [code, name, sample, price, hours, parameters] of tests) {
      await tx.query(
        `INSERT INTO lab_tests (code, name, sample_type, price, turnaround_hours, parameters)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, name, sample, price, hours, JSON.stringify(parameters)],
      );
    }
    for (const [index, [name, phone, dob, gender]] of patients.entries()) {
      // The first two patients already have logins; the rest demonstrate account activation.
      const user =
        index < 2
          ? await one(
              tx,
              `INSERT INTO users (login, password_hash, full_name, role) VALUES ($1, $2, $3, 'PATIENT') RETURNING id`,
              [phone, passwordHash, name],
            )
          : undefined;
      await tx.query(
        'INSERT INTO patients (full_name, phone, dob, gender, user_id) VALUES ($1, $2, $3, $4, $5)',
        [name, phone, dob, gender, user?.id ?? null],
      );
    }
  });
  return true;
}

/** Tops up two weeks of sessions; existing and cancelled ones are left alone. */
async function seedSessions() {
  await withTx(async (tx) => {
    for (const [login, , , branch, start, end, minutes] of doctors) {
      await tx.query(
        `INSERT INTO clinic_sessions (doctor_id, branch_id, starts_at, ends_at, slot_minutes, capacity)
         SELECT d.id, b.id, (day + $3::time) AT TIME ZONE $5, (day + $4::time) AT TIME ZONE $5, $6,
                (EXTRACT(EPOCH FROM $4::time - $3::time) / 60)::int / $6
           FROM doctors d JOIN users u ON u.id = d.user_id AND u.login = $1
           JOIN branches b ON b.code = $2
          CROSS JOIN LATERAL (
            SELECT (now() AT TIME ZONE $5)::date + n AS day FROM generate_series(0, 13) n
          ) days
          -- The overlap constraint ignores cancelled sessions; do not bring those back.
          WHERE NOT EXISTS (SELECT 1 FROM clinic_sessions s
                             WHERE s.doctor_id = d.id AND s.starts_at = (day + $3::time) AT TIME ZONE $5)
         ON CONFLICT DO NOTHING`,
        [login, branch, start, end, config.timezone, minutes],
      );
    }
  });
}

async function seedActivity() {
  const admin = await one<Actor>(
    pool,
    `SELECT id, role, full_name AS name, branch_id AS "branchId", NULL AS "patientId", NULL AS "doctorId"
       FROM users WHERE role = 'ADMIN' LIMIT 1`,
  );
  const people = await many(pool, 'SELECT id FROM patients ORDER BY mrn');
  const session = await one(
    pool,
    `SELECT s.id FROM clinic_sessions s JOIN doctors d ON d.id = s.doctor_id
       JOIN users u ON u.id = d.user_id AND u.login = 'dr.rahman@carequeue.test'
      WHERE s.ends_at > now() ORDER BY s.starts_at LIMIT 1`,
  );
  // A waiting room to look at: three arrived, two still on their way.
  for (const index of [1, 2, 3, 0, 4]) {
    const { id } = await withTx((tx) =>
      book(tx, admin!, { sessionId: session.id, patientId: people[index].id }),
    );
    if ([1, 2, 3].includes(index)) await withTx((tx) => checkIn(tx, admin!, id)).catch(() => {});
  }
  // Two lab orders waiting at Dhanmondi.
  await withTx(async (tx) => {
    for (const [index, codes] of [
      [0, ['CBC', 'FBS']],
      [1, ['LIPID']],
    ] as const) {
      const order = await one(
        tx,
        `INSERT INTO test_orders (patient_id, branch_id, ordered_by)
         VALUES ($1, (SELECT id FROM branches WHERE code = 'DHN'), $2) RETURNING id, branch_id`,
        [people[index].id, admin!.id],
      );
      const charges = [];
      for (const code of codes) {
        const item = await one(
          tx,
          `INSERT INTO order_items (order_id, test_id) SELECT $1, id FROM lab_tests WHERE code = $2
           RETURNING id, test_id`,
          [order.id, code],
        );
        const test = await one(tx, 'SELECT name, price FROM lab_tests WHERE id = $1', [item.test_id]);
        charges.push({
          description: test.name,
          amount: test.price,
          sourceType: 'TEST' as const,
          sourceId: item.id,
        });
      }
      await createInvoice(tx, people[index].id, order.branch_id, charges);
    }
  });
}

export async function ensureDemoData() {
  const fresh = await seedDirectory();
  await seedSessions();
  if (fresh) await seedActivity();
}
