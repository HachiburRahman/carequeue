export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (message = 'You are not allowed to do that') =>
  new AppError(403, 'FORBIDDEN', message);
export const conflict = (code: string, message: string) => new AppError(409, code, message);
export const staleVersion = () =>
  conflict('STALE_VERSION', 'Someone else changed this record. Reload and try again.');

/** Database constraints are the last line of defence; translate them into useful messages. */
const CONSTRAINTS: Record<string, [string, string]> = {
  appointment_slot_once: ['SLOT_TAKEN', 'That slot was just taken. Pick another one.'],
  appointment_patient_once: ['ALREADY_BOOKED', 'This patient already has an appointment in this session.'],
  appointment_one_in_room: ['ROOM_BUSY', 'Finish the current consultation before calling the next patient.'],
  doctor_no_overlap: ['DOCTOR_OVERLAP', 'The doctor already has a session during that time.'],
  patients_no_duplicates: [
    'DUPLICATE_PATIENT',
    'This patient is already registered. Search by phone number.',
  ],
  users_login_key: ['LOGIN_TAKEN', 'An account with that login already exists.'],
  four_eyes: ['FOUR_EYES', 'A report cannot be approved by the person who entered it.'],
};

export function fromDbError(err: unknown): AppError | undefined {
  const { constraint, code } = err as { constraint?: string; code?: string };
  // Foreign key violation: the request named a patient, doctor or branch that does not exist.
  if (code === '23503') return notFound('A record this request refers to was');
  const hit = constraint ? CONSTRAINTS[constraint] : undefined;
  return hit && conflict(hit[0], hit[1]);
}
