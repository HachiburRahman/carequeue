# Database schema

Generated from [`001_init.sql`](../apps/api/migrations/001_init.sql), which is the source of truth.

```mermaid
erDiagram
    branches ||--o{ users : employs
    branches ||--o{ clinic_sessions : hosts
    branches ||--o{ test_orders : collects
    branches ||--o{ invoices : bills
    users ||--o{ auth_sessions : signs_in
    users ||--o| patients : "may own"
    users ||--o| doctors : is
    patients ||--o| activation_codes : has
    patients ||--o{ appointments : books
    patients ||--o{ test_orders : has
    patients ||--o{ invoices : owes
    patients ||--o{ notifications : receives
    doctors ||--o{ clinic_sessions : runs
    clinic_sessions ||--o{ appointments : contains
    test_orders ||--|{ order_items : includes
    lab_tests ||--o{ order_items : "is ordered as"
    order_items ||--o{ reports : "has versions"
    users ||--o{ reports : "enters and approves"
    invoices ||--|{ invoice_lines : itemises
    invoices ||--o{ payments : "ledger"
    users ||--o{ idempotency_keys : sends
    users ||--o{ audit_log : acts

    users {
        uuid id PK
        text login UK
        text password_hash
        user_role role
        int branch_id FK
    }
    patients {
        uuid id PK
        text mrn UK
        text phone
        text full_name
        date dob
        uuid user_id FK
    }
    doctors {
        uuid id PK
        uuid user_id FK
        text specialty
        int consultation_fee
    }
    clinic_sessions {
        uuid id PK
        uuid doctor_id FK
        int branch_id FK
        timestamptz starts_at
        timestamptz ends_at
        int capacity
        int delay_minutes
        session_status status
        int version
    }
    appointments {
        uuid id PK
        uuid session_id FK
        uuid patient_id FK
        int serial_no
        appointment_status status
        timestamptz requeued_at
    }
    order_items {
        uuid id PK
        uuid order_id FK
        int test_id FK
        item_status status
        text barcode UK
        timestamptz due_at
        int version
    }
    reports {
        uuid id PK
        uuid order_item_id FK
        int version_no
        jsonb results
        report_status status
        uuid entered_by FK
        uuid approved_by FK
    }
    invoices {
        uuid id PK
        text number UK
        uuid patient_id FK
        int branch_id FK
        int discount
    }
    invoice_lines {
        uuid id PK
        uuid invoice_id FK
        int amount
        text source_type
        uuid source_id
        timestamptz voided_at
    }
    payments {
        uuid id PK
        uuid invoice_id FK
        payment_kind kind
        int amount
        text method
    }
    notifications {
        uuid id PK
        uuid patient_id FK
        text dedupe_key UK
        text delivery_status
        int attempts
    }
    audit_log {
        bigint id PK
        uuid actor_id FK
        text action
        text entity_type
        text entity_id
        jsonb details
    }
```

`invoice_balances` is a view: balances are always computed from lines and the ledger, never stored.

## Rules the database enforces

| Rule                                                           | Mechanism                            |
| -------------------------------------------------------------- | ------------------------------------ |
| One live appointment per serial, and per patient, in a session | partial unique indexes               |
| One patient in the consulting room per session                 | partial unique index                 |
| A doctor is never in two sessions at once, across branches     | GiST exclusion constraint            |
| The same person is not registered twice                        | unique on phone, name, date of birth |
| A report is not approved by its author                         | check constraint                     |
| Released reports are never rewritten                           | trigger                              |
| Payments and audit entries are never edited or deleted         | triggers                             |
| A service is billed at most once                               | unique on invoice line source        |

Triggers stop application bugs and stray SQL. They do not stop a database owner, who can drop them; production
should run the app under a role that owns no tables (see the limitations in [SOLUTION.md](SOLUTION.md)).
