-- One-time correction of records written by earlier bugs. A fresh database has nothing to correct.

-- 1. Patients who checked in, were skipped and never returned were closed as no-shows and stayed charged.
--    Only they can be NO_SHOW with a check-in time. Money already paid becomes credit on the invoice.
WITH unseen AS (
  UPDATE appointments a SET status = 'NEEDS_RESCHEDULE'
    FROM clinic_sessions s
   WHERE s.id = a.session_id AND a.status = 'NO_SHOW' AND a.checked_in_at IS NOT NULL
  RETURNING a.id, a.patient_id, s.branch_id
), voided AS (
  UPDATE invoice_lines l SET voided_at = now()
    FROM unseen u
   WHERE l.source_type = 'APPOINTMENT' AND l.source_id = u.id AND l.voided_at IS NULL
), told AS (
  INSERT INTO notifications (patient_id, message, dedupe_key)
  SELECT patient_id,
         'We have removed the fee for a consultation you did not receive. If you paid it, ask reception about a refund.',
         'corrected:' || id
    FROM unseen
)
INSERT INTO audit_log (action, entity_type, entity_id, branch_id, details)
SELECT 'appointment.charge_corrected', 'appointment', id::text, branch_id, '{}' FROM unseen;

-- 2. The demo top-up re-opened cancelled sessions. A copy is an upcoming session with a cancelled twin
--    that nobody created by hand (that would be in the audit trail) and where nobody has been seen.
WITH copies AS (
  UPDATE clinic_sessions s
     SET status = 'CANCELLED', note = c.note, version = s.version + 1
    FROM clinic_sessions c
   WHERE c.doctor_id = s.doctor_id AND c.starts_at = s.starts_at AND c.status = 'CANCELLED'
     AND s.status = 'SCHEDULED' AND s.starts_at > now()
     AND NOT EXISTS (SELECT 1 FROM audit_log l
                      WHERE l.entity_type = 'session' AND l.entity_id = s.id::text
                        AND l.action = 'session.created')
     AND NOT EXISTS (SELECT 1 FROM appointments a
                      WHERE a.session_id = s.id AND a.status IN ('IN_CONSULTATION', 'COMPLETED'))
  RETURNING s.id, s.branch_id
), affected AS (
  UPDATE appointments a SET status = 'NEEDS_RESCHEDULE'
    FROM copies
   WHERE a.session_id = copies.id AND a.status IN ('BOOKED', 'CHECKED_IN', 'SKIPPED')
  RETURNING a.id, a.patient_id
), voided AS (
  UPDATE invoice_lines l SET voided_at = now()
    FROM affected a
   WHERE l.source_type = 'APPOINTMENT' AND l.source_id = a.id AND l.voided_at IS NULL
), told AS (
  INSERT INTO notifications (patient_id, message, dedupe_key)
  SELECT patient_id, 'A session you booked had been cancelled and was re-opened by mistake. Please choose another time.',
         'cancel:' || id
    FROM affected
  ON CONFLICT (dedupe_key) DO NOTHING
)
INSERT INTO audit_log (action, entity_type, entity_id, branch_id, details)
SELECT 'session.cancelled', 'session', id::text, branch_id, '{"reason": "Re-opened by mistake"}' FROM copies;
