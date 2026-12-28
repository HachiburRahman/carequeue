-- Core schema. Invariants that must never break are enforced here, not only in
-- application code, so a bug or a race cannot corrupt the data.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE user_role AS ENUM ('PATIENT', 'DOCTOR', 'RECEPTIONIST', 'LAB_TECH', 'PATHOLOGIST', 'ADMIN');
CREATE TYPE session_status AS ENUM ('SCHEDULED', 'CANCELLED', 'CLOSED');
CREATE TYPE appointment_status AS ENUM
  ('BOOKED', 'CHECKED_IN', 'IN_CONSULTATION', 'SKIPPED', 'COMPLETED', 'CANCELLED', 'NO_SHOW', 'NEEDS_RESCHEDULE');
CREATE TYPE item_status AS ENUM
  ('ORDERED', 'SAMPLE_COLLECTED', 'IN_PROCESSING', 'AWAITING_REVIEW', 'RELEASED', 'CANCELLED');
CREATE TYPE report_status AS ENUM ('SUBMITTED', 'RETURNED', 'RELEASED', 'SUPERSEDED');
CREATE TYPE payment_kind AS ENUM ('PAYMENT', 'REFUND');

CREATE TABLE branches (
  id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code    text NOT NULL UNIQUE,
  name    text NOT NULL,
  address text NOT NULL
);

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  login         text NOT NULL UNIQUE,            -- email for staff, phone for patients
  password_hash text NOT NULL,
  full_name     text NOT NULL,
  role          user_role NOT NULL,
  branch_id     integer REFERENCES branches(id),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT branch_bound_roles CHECK (role NOT IN ('RECEPTIONIST', 'LAB_TECH') OR branch_id IS NOT NULL)
);

CREATE TABLE auth_sessions (
  token_hash text PRIMARY KEY,                    -- only the SHA-256 of the cookie value is stored
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

-- One patient record shared by every branch.
CREATE SEQUENCE patient_mrn_seq START 1001;
CREATE TABLE patients (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mrn        text NOT NULL UNIQUE DEFAULT 'MRN-' || nextval('patient_mrn_seq'),
  full_name  text NOT NULL,
  phone      text NOT NULL,
  dob        date NOT NULL,
  gender     text NOT NULL CHECK (gender IN ('F', 'M', 'OTHER')),
  address    text,
  user_id    uuid UNIQUE REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX patients_no_duplicates ON patients (phone, lower(full_name), dob);
CREATE INDEX patients_name_idx ON patients (lower(full_name) text_pattern_ops);

-- One-time codes issued at the front desk so that knowing a phone number is not
-- enough to claim someone's medical history.
CREATE TABLE activation_codes (
  patient_id uuid PRIMARY KEY REFERENCES patients(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts   integer NOT NULL DEFAULT 0
);

CREATE TABLE doctors (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL UNIQUE REFERENCES users(id),
  specialty        text NOT NULL,
  consultation_fee integer NOT NULL CHECK (consultation_fee >= 0)   -- minor units (paisa)
);

CREATE TABLE clinic_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id     uuid NOT NULL REFERENCES doctors(id),
  branch_id     integer NOT NULL REFERENCES branches(id),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  slot_minutes  integer NOT NULL CHECK (slot_minutes BETWEEN 5 AND 120),
  capacity      integer NOT NULL CHECK (capacity > 0),
  delay_minutes integer NOT NULL DEFAULT 0 CHECK (delay_minutes BETWEEN 0 AND 480),
  status        session_status NOT NULL DEFAULT 'SCHEDULED',
  note          text,
  version       integer NOT NULL DEFAULT 1,
  CHECK (ends_at > starts_at),
  -- A doctor cannot be in two places at once, across all branches.
  CONSTRAINT doctor_no_overlap EXCLUDE USING gist
    (doctor_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (status <> 'CANCELLED')
);
CREATE INDEX clinic_sessions_branch_time ON clinic_sessions (branch_id, starts_at);

CREATE TABLE appointments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id    uuid NOT NULL REFERENCES clinic_sessions(id),
  patient_id    uuid NOT NULL REFERENCES patients(id),
  serial_no     integer NOT NULL CHECK (serial_no > 0),
  status        appointment_status NOT NULL DEFAULT 'BOOKED',
  booked_by     uuid NOT NULL REFERENCES users(id),
  booked_at     timestamptz NOT NULL DEFAULT now(),
  checked_in_at timestamptz,
  called_at     timestamptz,
  completed_at  timestamptz,
  requeued_at   timestamptz,                  -- set when a skipped patient returns; they join the back
  cancel_reason text
);
-- The double-booking guarantee: one live appointment per serial and per patient.
CREATE UNIQUE INDEX appointment_slot_once ON appointments (session_id, serial_no) WHERE status <> 'CANCELLED';
CREATE UNIQUE INDEX appointment_patient_once ON appointments (session_id, patient_id) WHERE status <> 'CANCELLED';
-- A doctor sees one patient at a time.
CREATE UNIQUE INDEX appointment_one_in_room ON appointments (session_id) WHERE status = 'IN_CONSULTATION';
CREATE INDEX appointments_patient_idx ON appointments (patient_id, booked_at DESC);

CREATE TABLE lab_tests (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code             text NOT NULL UNIQUE,
  name             text NOT NULL,
  sample_type      text NOT NULL,
  price            integer NOT NULL CHECK (price >= 0),
  turnaround_hours integer NOT NULL CHECK (turnaround_hours > 0),
  parameters       jsonb NOT NULL                 -- [{name, unit, low, high}]
);

CREATE TABLE test_orders (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES patients(id),
  branch_id  integer NOT NULL REFERENCES branches(id),
  ordered_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE sample_barcode_seq START 100001;
CREATE TABLE order_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES test_orders(id),
  test_id      integer NOT NULL REFERENCES lab_tests(id),
  status       item_status NOT NULL DEFAULT 'ORDERED',
  barcode      text UNIQUE,
  collected_at timestamptz,
  due_at       timestamptz,
  version      integer NOT NULL DEFAULT 1,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_items_worklist ON order_items (status, updated_at);

CREATE TABLE reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_item_id uuid NOT NULL REFERENCES order_items(id),
  version_no    integer NOT NULL,
  results       jsonb NOT NULL,
  comments      text,
  status        report_status NOT NULL DEFAULT 'SUBMITTED',
  entered_by    uuid NOT NULL REFERENCES users(id),
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  approved_by   uuid REFERENCES users(id),
  released_at   timestamptz,
  review_note   text,
  amend_reason  text,
  UNIQUE (order_item_id, version_no),
  CONSTRAINT four_eyes CHECK (approved_by IS NULL OR approved_by <> entered_by),
  CONSTRAINT released_is_approved CHECK (status <> 'RELEASED' OR (approved_by IS NOT NULL AND released_at IS NOT NULL))
);
CREATE UNIQUE INDEX one_current_release ON reports (order_item_id) WHERE status = 'RELEASED';

CREATE SEQUENCE invoice_number_seq START 1;
CREATE TABLE invoices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number          text NOT NULL UNIQUE DEFAULT 'INV-' || lpad(nextval('invoice_number_seq')::text, 6, '0'),
  patient_id      uuid NOT NULL REFERENCES patients(id),
  branch_id       integer NOT NULL REFERENCES branches(id),
  discount        integer NOT NULL DEFAULT 0 CHECK (discount >= 0),
  discount_reason text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE invoice_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id  uuid NOT NULL REFERENCES invoices(id),
  description text NOT NULL,
  amount      integer NOT NULL CHECK (amount >= 0),
  source_type text NOT NULL CHECK (source_type IN ('APPOINTMENT', 'TEST')),
  source_id   uuid NOT NULL,
  voided_at   timestamptz,
  UNIQUE (source_type, source_id)                 -- a service is never billed twice
);

-- Append-only money ledger. Corrections are new rows, never edits.
CREATE TABLE payments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id  uuid NOT NULL REFERENCES invoices(id),
  kind        payment_kind NOT NULL,
  amount      integer NOT NULL CHECK (amount > 0),
  method      text NOT NULL CHECK (method IN ('CASH', 'CARD', 'MOBILE')),
  reason      text,
  received_by uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE VIEW invoice_balances AS
SELECT i.id AS invoice_id,
       COALESCE(l.gross, 0)::int AS gross,
       LEAST(i.discount, COALESCE(l.gross, 0))::int AS discount,
       COALESCE(p.paid, 0)::int AS paid,
       (COALESCE(l.gross, 0) - LEAST(i.discount, COALESCE(l.gross, 0)) - COALESCE(p.paid, 0))::int AS due
FROM invoices i
LEFT JOIN LATERAL (
  SELECT SUM(amount) AS gross FROM invoice_lines WHERE invoice_id = i.id AND voided_at IS NULL
) l ON true
LEFT JOIN LATERAL (
  SELECT SUM(CASE WHEN kind = 'PAYMENT' THEN amount ELSE -amount END) AS paid FROM payments WHERE invoice_id = i.id
) p ON true;

-- In-app notifications double as a transactional outbox for SMS delivery.
CREATE TABLE notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id      uuid NOT NULL REFERENCES patients(id),
  message         text NOT NULL,
  dedupe_key      text NOT NULL UNIQUE,
  delivery_status text NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'SENT', 'FAILED')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  read_at         timestamptz
);
CREATE INDEX notifications_outbox ON notifications (next_attempt_at) WHERE delivery_status = 'PENDING';
CREATE INDEX notifications_patient ON notifications (patient_id, created_at DESC);

CREATE TABLE idempotency_keys (
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key          text NOT NULL,
  request_hash text NOT NULL,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id    uuid REFERENCES users(id),
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   text NOT NULL,
  branch_id   integer REFERENCES branches(id),
  details     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_entity ON audit_log (entity_type, entity_id, id);

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER payments_append_only BEFORE UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- A released report is a medical record: it can only be superseded, never rewritten.
CREATE FUNCTION protect_released_report() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reports cannot be deleted';
  END IF;
  IF OLD.status IN ('RELEASED', 'SUPERSEDED') AND NOT (
       OLD.status = 'RELEASED' AND NEW.status = 'SUPERSEDED'
       AND (NEW.results, NEW.comments, NEW.entered_by, NEW.approved_by, NEW.released_at)
           IS NOT DISTINCT FROM (OLD.results, OLD.comments, OLD.entered_by, OLD.approved_by, OLD.released_at)
     ) THEN
    RAISE EXCEPTION 'released reports are immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER reports_immutable BEFORE UPDATE OR DELETE ON reports
  FOR EACH ROW EXECUTE FUNCTION protect_released_report();
