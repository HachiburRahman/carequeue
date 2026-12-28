# CareQueue: solution notes

## 1. How I read the problem

The business did not lose control because it lacks screens. It lost control because several people now act on the
same facts (a slot, a queue, a sample, a bill) with no shared, current and trustworthy version of them. Most of
the listed complaints follow from that:

- two patients get one slot, because nothing arbitrates between two bookings;
- patients crowd reception, because only reception knows the queue;
- schedule changes and finished reports go unannounced, because telling people is a separate manual chore;
- records change and nobody knows who did it, because changes leave no trace.

## 2. What I prioritised

| Priority | Problem                                                | Why first                                                            |
| -------- | ------------------------------------------------------ | -------------------------------------------------------------------- |
| 1        | Booking and queue integrity                            | Affects every visit; errors are visible and damage trust immediately |
| 2        | Telling patients what changed (queue, delays, reports) | Removes most front-desk interruptions and wasted journeys            |
| 3        | Diagnostic workflow and report release                 | Highest clinical risk: a wrong or premature result can harm someone  |
| 4        | Access control and accountability                      | Medical data; a precondition for using the system at all             |
| 5        | Billing correctness                                    | Money errors are costly and hard to reconstruct later                |

Management reporting got a small live dashboard, because it can be derived once the data above is reliable.

Deliberately left out: inventory, payroll, prescriptions, online payment, chat, staff administration screens.

## 3. Solution

One web application with a view per role, sharing one patient register across branches.

- **Booking.** A session has numbered slots; the serial is assigned at booking. Rescheduling either secures the
  new slot and releases the old one, or does nothing.
- **Queue.** Check in, call, complete, skip, return. Patients see their serial, who is being seen, how many are
  ahead and an estimated time based on the doctor's actual pace that day. They are told when they are next but one.
- **Disruption.** A delay or cancellation is one action. Every affected patient is notified in the same
  transaction; cancelled bookings are flagged for rebooking and their charges removed.
- **Diagnostics.** Ordered → sample collected (barcode, due time) → processing → awaiting review → released.
  Unusable samples go back with a request to the patient. Overdue work is listed first. A released report can only
  be amended as a new, separately approved version.
- **Billing.** Charges arise from real events (check-in, test order). Payments and refunds form an append-only
  ledger. Large discounts and refunds need a manager.

## 4. Technical decisions and trade-offs

| Decision                                                         | Benefit                                                                     | Cost                                                     |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------- |
| Invariants as PostgreSQL constraints and triggers                | Hold under races and application bugs                                       | Some rules live in SQL and need migrations to change     |
| Row lock per session for booking and calling                     | Simple, correct ordering                                                    | Bookings for one session are serialised (they are brief) |
| Version numbers on samples and sessions                          | A stale screen cannot overwrite newer work                                  | Users occasionally have to reload and retry              |
| Idempotency keys on bookings, orders and payments                | Double clicks and retries act once                                          | Extra table, cleaned daily                               |
| Server-Sent Events fed by `LISTEN/NOTIFY`                        | Live on every API instance, no Redis; sent only on commit; auto-reconnects  | One-way only; needs a direct database connection         |
| Events carry only "what kind of thing changed"                   | No patient data on the event channel; authorisation stays in the API        | Clients refetch more than strictly necessary             |
| Transactional outbox for messages                                | No message for a rolled-back change, none lost after a commit               | Delivery is at-least-once, a few seconds behind          |
| Server-side sessions in an HttpOnly, SameSite=Strict cookie      | Sign-out and deactivation take effect at once; script cannot read the token | A database read per request                              |
| Hand-written SQL with `pg`, no ORM                               | Exact control of locks, constraints and transactions                        | More typing; row types are not checked by the compiler   |
| One route definition gives authorisation, validation and OpenAPI | No endpoint without a declared access rule; docs cannot drift               | A small in-house layer to learn                          |
| Modular monolith, one deployable                                 | Transactions across modules; cheap to run                                   | Modules scale together                                   |

## 5. Handling failure

- Any multi-step change is one database transaction; deadlocks are retried automatically.
- The browser keeps the same request key until it knows the outcome, so retrying after a dropped connection is safe.
- If the live connection drops, the screen says so, reconnects and refetches; a one-minute poll is the backstop.
- Failed message deliveries back off and stop after five attempts, marked `FAILED`.
- Background jobs use `SKIP LOCKED`, so several instances do not repeat work.
- Sessions that ran out are closed automatically: absentees become no-shows; people who arrived but were not seen
  are not charged and are asked to rebook.
- Internal errors are logged on the server and never shown to users.

## 6. Security and privacy

- Every endpoint checks role, and ownership or branch, on the server.
- Reception sees test progress, never clinical values.
- A phone number alone cannot claim a record: activation needs a one-time code from the desk (24 hours, 5 attempts).
- Passwords are hashed with scrypt; sign-in is rate-limited; only token hashes are stored.
- Reads of patient records and reports are audited, as are changes.
- Request bodies, cookies and query strings are kept out of logs; API responses are not cacheable.

## 7. Assumptions

- Bangladesh: Dhaka time, taka stored as whole paisa, 11-digit mobile numbers.
- Patients are identified by phone, name and date of birth; a family may share a phone.
- Appointments are serial-based within a session, as is usual locally; the time shown is an estimate.
- The consultation fee is charged on arrival, so cancelled bookings cost nothing.
- Reports are not withheld for unpaid bills: access to one's results should not depend on the cashier.
- Front desk may discount up to 10%.
- Pathologists review for all branches; lab technicians work in one.
- Any doctor may open any patient's history (cover and referrals happen); every access is audited.

## 8. Known limitations

- SMS is simulated; there is no real gateway, email or push.
- No staff administration, password reset, multi-factor sign-in or patient-detail editing screens.
- The app connects as the database owner. Production should use a restricted role so triggers cannot be removed.
- No encryption of individual fields; relies on disk and transport encryption from the host.
- Results are numeric only, with one reference range per parameter (not by age or sex), and no file attachments.
- No recurring-schedule templates; sessions are opened one at a time (demo data tops itself up).
- Live updates refetch all open data; at larger scale they should target specific queries.
- Lists are capped rather than paginated.
- The sign-in rate limit is per instance.
- Tests cover the API; the web client was checked by hand.

## 9. Next steps

1. Real SMS gateway and delivery-failure follow-up list for reception.
2. Staff administration, password reset and multi-factor sign-in for staff.
3. Restricted database role, backups with tested restore, error monitoring.
4. Recurring schedules, and a waiting-list that fills cancelled slots automatically.
5. Browser end-to-end tests for the booking and release journeys.
6. A screen that shows the queue in the waiting room, by serial only.
