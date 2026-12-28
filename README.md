# CareQueue

Appointments, live queues, diagnostics and billing for a multi-branch healthcare business.
All data in this project is fictional.

- **Why it is built this way:** [docs/SOLUTION.md](docs/SOLUTION.md)
- **Database diagram:** [docs/ERD.md](docs/ERD.md)
- **API documentation (Swagger):** `/api/docs` on a running instance

## Run locally

Requires Node 22.12+ and Docker.

```bash
cp .env.example .env
npm ci
npm run db:up
npm run db:seed
npm run dev
```

Open <http://localhost:5173>. The API listens on port 4000.

To run the production build instead (one server for both, on <http://localhost:4000>):

```bash
npm run build
npm start
```

## Demo accounts

Password for every account: `Demo@12345` (set `SEED_PASSWORD` before the first seed to change it).

| Role                  | Login                                                    | Can do                                                                  |
| --------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------- |
| Patient               | `01700000001`, `01700000002`                             | Book, move or cancel; follow the queue; read released reports and bills |
| Reception (Dhanmondi) | `reception.dhanmondi@carequeue.test`                     | Register, check in, run queues, order tests, take payments              |
| Reception (Uttara)    | `reception.uttara@carequeue.test`                        | Same, for Uttara                                                        |
| Doctor                | `dr.rahman@carequeue.test`, `dr.sultana@…`, `dr.karim@…` | Own queue, delays and cancellations, patient history                    |
| Lab technician        | `lab.dhanmondi@carequeue.test`, `lab.uttara@…`           | Collect samples, enter results                                          |
| Pathologist           | `pathologist@carequeue.test`                             | Approve, return and release reports                                     |
| Manager               | `admin@carequeue.test`                                   | Dashboard, audit trail, large discounts, refunds                        |

Sample sessions are created for the next 14 days.

## A five-minute tour

1. Sign in as **Reception (Dhanmondi)** and open Dr. Rahman's queue. Check a patient in and press **Call next**.
2. In a private window, sign in as patient `01700000001`. Watch the position change without reloading.
3. Back at reception, **Announce delay**. The patient gets an update immediately.
4. As **Lab technician**, collect a sample, start analysis and submit results.
5. As **Pathologist**, approve. The patient's report appears, with a notification.
6. As **Manager**, review the dashboard and audit trail.

Activation codes look like `1006-K7MNP2QR`; the first part is the patient’s MRN number.

To try account activation: as reception, find patient `01700000003`, press **Activation code**, then use
"First time?" on the sign-in screen. If a relative already signs in with that phone number, the new account
signs in with the patient’s MRN instead.

## Tests

```bash
npm run db:up
npm test
```

The suite runs against a real PostgreSQL database (`TEST_DATABASE_URL`, name must end in `_test`, wiped on
each run). It covers concurrent booking and calling, idempotent retries, rollback of half-finished
operations, the report approval rules, payment limits, access control, the notification outbox and
commit-bound live events.

Other checks, also run by CI: `npm run lint`, `npm run typecheck`, `npm run build`.

## Configuration

| Variable            | Default                 | Purpose                                    |
| ------------------- | ----------------------- | ------------------------------------------ |
| `DATABASE_URL`      | required                | PostgreSQL connection                      |
| `TEST_DATABASE_URL` |                         | Disposable database for tests              |
| `PORT`              | `4000`                  | HTTP port                                  |
| `APP_TIMEZONE`      | `Asia/Dhaka`            | Defines "today"                            |
| `APP_ORIGIN`        | `http://localhost:5173` | Extra origins allowed to send writes       |
| `SESSION_TTL_HOURS` | `12`                    | Sign-in lifetime                           |
| `TRUST_PROXY`       | `false`                 | Set `true` behind a TLS proxy              |
| `COOKIE_SAMESITE`   | `strict`                | `none` when the web app is on another site |
| `VITE_API_URL`      | empty                   | Web build: API base URL when split-hosted  |
| `DEMO_DATA`         | `false`                 | Seed and top up fictional data at start-up |
| `SEED_PASSWORD`     | `Demo@12345`            | Password for seeded accounts               |

Never enable `DEMO_DATA` on a system holding real patient data.

## Deploy

The `Dockerfile` builds one image that migrates the database and serves the API and web app. `render.yaml`
deploys it with a PostgreSQL database on Render (**New → Blueprint**). Any Docker host works if it gives
`DATABASE_URL` a direct (not transaction-pooled) connection, which `LISTEN/NOTIFY` needs.

## Layout

```
apps/api/migrations   SQL schema and its invariants
apps/api/src/lib      route/authorisation layer, errors, idempotency, audit, events
apps/api/src/modules  one folder per business area
apps/api/test         integration tests
apps/web/src          React client
```
