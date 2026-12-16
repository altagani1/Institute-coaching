# 02 — Database Schema & Prisma Strategy

**Status:** Accepted · **Date:** 2026-07-26 · **Depends on:** `00-foundations.md` (binding), `context/sync-decision.md` (binding for all sync columns, conflict semantics, business-number allocation), `context/requirements.md` (source of truth).

This document defines every table, column, constraint, and index in the Institute-ERP Postgres database (Supabase), the Prisma schema organization, and the migration/seed strategy. It does **not** re-decide anything owned by foundations or the sync spec; where those documents fix a shape (sync metadata columns, `attendance_sheets`/`attendance_entries`, `number_sequences`, the sync tables of sync-decision §3.2), this document supplies the full physical definition around that shape.

---

## 1. Schema-wide conventions

### 1.1 Column packs (shorthand used in every table listing)

To avoid repeating ten boilerplate columns per table, each table header names the packs it includes. These are exact column definitions, not suggestions.

| Pack | Columns | Applied to |
|---|---|---|
| `TEN` | `id uuid PK` (UUIDv7, **writer-supplied, no DB default** — ADR-3), `institute_id uuid NOT NULL REFERENCES institutes(id)` | every tenant table |
| `AUD` | `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL`, `created_by uuid`, `updated_by uuid`, `version int NOT NULL DEFAULT 1` | every mutable table (ADR-6) |
| `SYNC` | `row_version bigint NOT NULL` (pull cursor, assigned by services from `institute_sync_counters`), `hlc text NOT NULL` (last-write HLC; services stamp a server HLC for online writes) | every table in sync categories **F/M/S/R** |
| `FHLC` | `field_hlc jsonb NOT NULL DEFAULT '{}'` | category **M** tables only (field-level LWW) |
| `SOFT` | `deleted_at timestamptz NULL` (tombstone; ships through pull) | soft-deletable tables only — never on F-category money tables, `audit_logs`, attendance, or auth/session tables (ADR-6) |

Each table also carries a **sync category tag** `[F]`, `[M]`, `[S]`, `[R]`, `[O]` per sync-decision §4 (`O` = online-only, never in the local mirror, no `SYNC` pack).

### 1.2 Index rules (global)

1. `institute_id` is the **first column of every composite index** on tenant tables (ADR-2).
2. Every synced (F/M/S/R) table gets `idx_<table>_institute_id_row_version (institute_id, row_version)` — the pull-bucket scan index (sync-decision §3.1). These are not repeated in per-table listings; treat them as present.
3. Live-row uniqueness uses partial unique indexes `… WHERE deleted_at IS NULL` (ADR-6).
4. FK columns that are queried standalone get their own index; FKs only traversed from the parent do not (Postgres does not auto-index FK columns).
5. Names follow ADR-4: `idx_`, `uq_`, `fk_`, `chk_`, `excl_` (exclusion).

### 1.3 Extensions, roles, RLS template

Required extensions (created in the baseline migration): `pg_trgm` (name fuzzy search, AI question-stem dedup — §9), `btree_gist` (timetable/teacher double-booking exclusion constraints), `citext` (case-insensitive email), `pg_partman` (audit-log partition management, §2.8).

The application connects as `app_runtime`, a non-`BYPASSRLS` role; migrations run as `app_migrator`, the DDL owner (role names and rights fixed by 04 §4.1 — 11 §3 must use the same pair). Every tenant table gets the identical policy pair, emitted by a migration helper:

```sql
ALTER TABLE students ENABLE ROW LEVEL SECURITY;
ALTER TABLE students FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON students
  USING (institute_id = current_setting('app.institute_id', true)::uuid);
CREATE POLICY platform_access ON students
  USING (current_setting('app.role', true) = 'super_admin');  -- platform DAL only (ADR-2)
```

**Financial immutability is enforced at the grant level, not with triggers:**

```sql
REVOKE DELETE ON fee_payments, payment_voids, expense_vouchers, audit_logs FROM app_runtime;
-- fee_payments: only resolution/metadata columns are updatable; amount/identity columns are frozen
GRANT UPDATE (status, receipt_no, held_reason, held_resolved_by, held_resolved_at,
              updated_at, updated_by, version, row_version, hlc)
  ON fee_payments TO app_runtime;
```

**No business triggers.** `updated_at`/`version`/`row_version`/audit rows are written by the services layer in the same transaction (ADR-6, sync-decision §3.1) — triggers would create writes invisible to the service/audit path and to the sync counter. The only DB-side automation is `DEFAULT now()` on `created_at`.

### 1.4 Derived-value policy

Percentages are stored as **integer basis points** (`*_bp int`, 0–10000) everywhere — discounts, grading bands, report-card percentages — for the same JS/IndexedDB/JSON round-trip reason that money is integer paisa (ADR-7). No `NUMERIC`/Decimal columns exist in the schema. Marks are whole integers (see §9 and Open questions).

---

## 2. Platform & identity domain

### 2.1 `institutes` — `[O]` platform table (not tenant-scoped, not synced)

```
institutes                                    AUD
  id                 uuid PK                  -- UUIDv7
  name               text NOT NULL
  slug               text NOT NULL            -- uq_institutes_slug (kebab-case, URL/subdomain-safe)
  status             institute_status NOT NULL DEFAULT 'active'   -- active|suspended|archived
  database_url_override text NULL             -- ADR-2 graduation path; read by Prisma client factory
  academy_group_id   uuid NULL REFERENCES academy_groups(id)   -- multi-branch grouping (11 §8.6)
  deleted_at         timestamptz NULL
-- IDX: uq_institutes_slug UNIQUE (slug) WHERE deleted_at IS NULL
```

`academy_groups` — `[O]` platform table (shape fixed by 11 §8.6: a branch is a separate institute, grouped for the owner's consolidated read-only dashboard):

```
academy_groups                                 AUD
  id                 uuid PK
  name               text NOT NULL
  owner_user_id      uuid NOT NULL REFERENCES users(id)
```

### 2.2 `institute_settings` — `[R]` one row per institute, pulled by all roles

```
institute_settings                            TEN AUD SYNC
  institute_id       uuid NOT NULL UNIQUE     -- uq_institute_settings_institute_id (1:1)
  timezone           text NOT NULL DEFAULT 'Asia/Karachi'   -- IANA (ADR-8)
  locale             text NOT NULL DEFAULT 'en'             -- 'en' | 'ur'
  currency           char(3) NOT NULL DEFAULT 'PKR'         -- display only; storage is paisa
  academic_year_start_month smallint NOT NULL DEFAULT 4     -- CHK 1..12
  billing_day        smallint NOT NULL DEFAULT 1            -- monthly-dues generation day (08 §1.4); CHK 1..28
  fee_due_day        smallint NOT NULL DEFAULT 10           -- default invoice due day; CHK 1..28
  proration          text NOT NULL DEFAULT 'none'           -- CHK IN ('none','half','daily'); mid-month admissions (08 §1.4)
  fee_reminder_stages smallint[] NOT NULL DEFAULT '{-3,0,3,7,14}'  -- days relative to due_date; reminder/overdue ladder (09 §5.2)
  attendance_backdate_limit_days smallint NOT NULL DEFAULT 3      -- marking window (07 §5.3)
  ai_enabled         boolean NOT NULL DEFAULT true          -- AI quota knobs (10 §6)
  ai_select_model    text NULL                              -- NULL = platform default model; Sonnet is the cost lever (10 §2)
  ai_monthly_generation_limit int NOT NULL DEFAULT 300
  ai_monthly_cost_ceiling_usd_micros bigint NOT NULL DEFAULT 25000000   -- $25 (10 §6)
  receipt_footer     text NULL
  logo_file_id       uuid NULL REFERENCES files(id)
  extras             jsonb NOT NULL DEFAULT '{}'            -- escape hatch for cosmetic prefs only
```

Settings are typed columns, not an EAV bag: every setting drives server logic (invoicing, reminders, backdate windows, AI quotas) and must be validatable by Zod and migratable — one column per knob, named exactly as the owning module doc (07/08/09/10) reads it. `extras` is confined to display preferences. SMS configuration (sender ID, quotas, balance, quiet hours) lives in `institute_sms_settings` (§10), owned by 09.

### 2.3 `users` — `[O]` (auth is online; the offline session snapshot lives in Dexie `session_cache`, not here)

```
users                                         AUD SOFT
  id                 uuid PK
  institute_id       uuid NULL REFERENCES institutes(id)    -- NULL only for role='super_admin'
  role               user_role NOT NULL                     -- super_admin|admin|teacher|receptionist
  email              citext NOT NULL                        -- globally unique: login has no tenant discriminator
  phone              text NULL                              -- E.164
  password_hash      text NOT NULL                          -- argon2id
  must_change_password boolean NOT NULL DEFAULT false       -- admin temp-password resets (04 §1.1)
  full_name          text NOT NULL
  status             user_status NOT NULL DEFAULT 'active'  -- active|disabled
  last_login_at      timestamptz NULL
-- CHK chk_users_super_admin_tenant: (role = 'super_admin') = (institute_id IS NULL)
-- IDX: uq_users_email UNIQUE (email) WHERE deleted_at IS NULL
-- IDX: idx_users_institute_id_role (institute_id, role)
```

Email is **globally unique** (trade-off: an owner running two institutes needs two emails; accepted because login happens before tenant resolution and per-tenant emails would force a tenant picker on every login).

### 2.4 `sessions` — `[O]`, hard-deleted by retention job (no SOFT; shape fixed by 04 §1.7)

One row per session, **rotated in place**: each refresh replaces `refresh_token_hash` and keeps the outgoing hash in `previous_token_hash` for a 60-second network-race grace window — not one row per token. 04's reuse-detection, denylist, and revocation mechanics, and the offline `session_cache` snapshot written on each refresh (sync §7), are all specified against this shape; a rotated-from row chain was rejected as a second representation of the same state machine.

```
sessions
  id                 uuid PK                    -- UUIDv7; the JWT `sid` claim (04 §1.3)
  institute_id       uuid NULL
  user_id            uuid NOT NULL REFERENCES users(id)
  refresh_token_hash text NOT NULL              -- sha256 of the opaque refresh secret; never store raw
  previous_token_hash text NULL                 -- rotated-out hash; honored inside the grace window only
  previous_valid_until timestamptz NULL         -- now + 60 s at rotation (04 §1.2)
  rotation_count     int NOT NULL DEFAULT 0
  device_id          uuid NULL REFERENCES sync_devices(id)
  ip                 inet NULL
  user_agent         text NULL
  platform           text NULL
  created_at         timestamptz NOT NULL DEFAULT now()
  last_used_at       timestamptz NULL
  absolute_expires_at timestamptz NOT NULL      -- login + 30 d (sync §7); rotation refuses past this
  revoked_at         timestamptz NULL
  revoke_reason      text NULL                  -- 'refresh_reuse' | 'logout' | 'admin' | 'password_changed' | …
-- IDX: uq_sessions_refresh_token_hash UNIQUE (refresh_token_hash)
-- IDX: idx_sessions_user_id_last_used_at (user_id, last_used_at DESC)
```

### 2.5 `login_history` — `[O]`, append-only, retention hard-delete after 400 days (04 §1.7)

```
login_history
  id                 uuid PK
  institute_id       uuid NULL
  user_id            uuid NULL                  -- NULL for failed logins on unknown identifiers (credential-stuffing visibility)
  identifier         text NOT NULL              -- normalized attempted identifier (email)
  event              login_event NOT NULL       -- full 04 §1.7 list: login_success|login_failed|logout|refresh_reused
                                                --   |lockout|unlock|password_changed|impersonation_start|impersonation_end
                                                --   (+ token_refreshed|token_revoked)
  session_id         uuid NULL                  -- sessions.id where applicable
  device_id          uuid NULL
  ip                 inet NULL
  user_agent         text NULL
  occurred_at        timestamptz NOT NULL DEFAULT now()
-- IDX: idx_login_history_user_id_occurred_at (user_id, occurred_at DESC)
-- IDX: idx_login_history_institute_id_occurred_at (institute_id, occurred_at DESC)
```

Auth events are *also* written to `audit_logs` per ADR-6; `login_history` is the cheap, prunable operational table backing the "login history" screen, while `audit_logs` is the tamper-evident record.

### 2.6 `impersonation_sessions` — `[O]` (enforces the time-box; audit_logs records start/stop/actions)

```
impersonation_sessions
  id                 uuid PK
  super_admin_id     uuid NOT NULL REFERENCES users(id)
  institute_id       uuid NOT NULL REFERENCES institutes(id)
  reason             text NOT NULL
  started_at         timestamptz NOT NULL DEFAULT now()
  expires_at         timestamptz NOT NULL       -- hard time-box; DAL rejects past this
  ended_at           timestamptz NULL
-- IDX: idx_impersonation_sessions_super_admin_id_started_at (super_admin_id, started_at DESC)
```

### 2.7 `files` — `[O]` upload metadata (Supabase Storage holds bytes; uploads are online-only per sync §10)

```
files                                          TEN AUD
  bucket             text NOT NULL              -- 'documents' | 'receipts' | 'papers' | 'expense-invoices' | 'attachments'
  path               text NOT NULL              -- <institute_id>/<uuid>.<ext>
  original_name      text NOT NULL
  mime_type          text NOT NULL
  size_bytes         bigint NOT NULL
  sha256             text NULL
  status             file_status NOT NULL DEFAULT 'pending'   -- pending|ready; two-phase upload (03 §8)
-- IDX: uq_files_bucket_path UNIQUE (bucket, path)
-- IDX: idx_files_pending (created_at) WHERE status = 'pending'   -- cleanup-uploads job (03 §8: pending > 24 h deleted)
```

`files` **is** the single upload-metadata registry of 03 §8.2 (there sketched as `attachments` with a polymorphic `entity_type`/`entity_id` pair). One shape: the physical table keeps the name `files`, adopts 03's `status pending|ready` lifecycle, and replaces the polymorphic pair with the typed satellite tables that reference `files(id)` (`student_documents`, `teacher_documents`, `expense_attachments`, `*_file_id` columns) — FK-checked ownership instead of an uncheckable string pair. Feature tables reference `files.id`, never raw paths.

### 2.8 `audit_logs` — `[O]`, append-only, **monthly range partitions**

Exact envelope from ADR-6; physicalized as a partitioned table so retention is `DROP PARTITION` (never `DELETE`):

```
audit_logs  PARTITION BY RANGE (occurred_at)
  id uuid, institute_id uuid NULL, actor_id uuid, actor_role user_role,
  on_behalf_of uuid NULL, action text NOT NULL, entity_type text, entity_id uuid,
  before jsonb NULL, after jsonb NULL, request_id text, source text NOT NULL,  -- 'online'|'sync'
  ip inet NULL, user_agent text NULL, occurred_at timestamptz NOT NULL
-- PK (occurred_at, id)                        -- partition key must be in the PK
-- IDX per partition: idx_audit_logs_institute_id_occurred_at (institute_id, occurred_at DESC)
-- IDX per partition: idx_audit_logs_entity (institute_id, entity_type, entity_id, occurred_at DESC)
-- CHK chk_audit_logs_source: source IN ('online','sync')
```

`pg_partman` manages the partition set (04 §5): monthly partitions pre-created ahead of time; partitions older than the **36-month retention** are dumped encrypted to object storage, then dropped — the only deletion path. Prisma maps to the parent table and is unaware of partitions (see §16).

---

## 3. Academic structure domain

### 3.1 `academic_sessions` — `[R]`

```
academic_sessions                              TEN AUD SYNC SOFT
  name               text NOT NULL              -- "2026-27"
  start_date         date NOT NULL
  end_date           date NOT NULL
  is_current         boolean NOT NULL DEFAULT false
-- CHK chk_academic_sessions_range: start_date < end_date
-- IDX: uq_academic_sessions_institute_id_name UNIQUE (institute_id, name) WHERE deleted_at IS NULL
-- IDX: uq_academic_sessions_current UNIQUE (institute_id) WHERE is_current AND deleted_at IS NULL
```

### 3.2 `batches` — `[M]` (cohort label used in the enrollment triple)

The requirements use "batch" and "academic session" nearly interchangeably ("Batch = academic session/year label"). Modeling decision: `academic_sessions` is the **calendar container** (dates, current flag, invoicing/reporting boundary); `batches` is the **cohort label students enroll into**, FK'd to a session. Most institutes will have exactly one batch per session (the bootstrap creates it automatically, named after the session); institutes running morning/evening cohorts get a second batch without a schema change. Rejected: collapsing them into one table — the sync spec's M-category and pull buckets name `batches` as a first-class enrollment coordinate, and a merged table would force "Morning/Evening" institutes into fake duplicate sessions with conflicting date ranges.

```
batches                                        TEN AUD SYNC FHLC SOFT
  academic_session_id uuid NOT NULL REFERENCES academic_sessions(id)
  name               text NOT NULL              -- "2026-27" | "2026-27 Evening"
  status             batch_status NOT NULL DEFAULT 'active'   -- active|closed
-- IDX: uq_batches_institute_id_name UNIQUE (institute_id, name) WHERE deleted_at IS NULL
-- IDX: idx_batches_institute_id_academic_session_id (institute_id, academic_session_id)
```

### 3.3 `classes` — `[M]` (grade levels; persist across years)

```
classes                                        TEN AUD SYNC FHLC SOFT
  name               text NOT NULL              -- "11th"
  level_order        smallint NOT NULL          -- sort key: 1..14 (Nursery..12th)
-- IDX: uq_classes_institute_id_name UNIQUE (institute_id, name) WHERE deleted_at IS NULL
```

### 3.4 `sections` — `[M]`

```
sections                                       TEN AUD SYNC FHLC SOFT
  class_id           uuid NOT NULL REFERENCES classes(id)
  name               text NOT NULL              -- "A"
  capacity           smallint NOT NULL DEFAULT 40   -- CHK capacity > 0
-- IDX: uq_sections_class_id_name UNIQUE (class_id, name) WHERE deleted_at IS NULL
-- IDX: uq_sections_id_class_id UNIQUE (id, class_id)   -- composite-FK target (see §3.7)
```

### 3.5 `subjects` — `[M]`

```
subjects                                       TEN AUD SYNC FHLC SOFT
  name               text NOT NULL              -- "Physics"
  code               text NOT NULL              -- "PHY"
-- IDX: uq_subjects_institute_id_code UNIQUE (institute_id, code) WHERE deleted_at IS NULL
```

### 3.6 `teacher_assignments` — `[M]` (the ownership-scoping root: ADR-5 data-driven scope, sync teacher pull bucket)

```
teacher_assignments                            TEN AUD SYNC FHLC SOFT
  teacher_id         uuid NOT NULL REFERENCES teachers(id)
  subject_id         uuid NOT NULL REFERENCES subjects(id)
  class_id           uuid NOT NULL REFERENCES classes(id)
  section_id         uuid NOT NULL REFERENCES sections(id)
  batch_id           uuid NOT NULL REFERENCES batches(id)
-- FK fk_teacher_assignments_section_class: (section_id, class_id) REFERENCES sections(id, class_id)
-- IDX: uq_teacher_assignments_scope UNIQUE (teacher_id, subject_id, class_id, section_id, batch_id) WHERE deleted_at IS NULL
-- IDX: idx_teacher_assignments_institute_id_teacher_id (institute_id, teacher_id)
-- IDX: idx_teacher_assignments_group (institute_id, class_id, section_id, batch_id)
```

This single table satisfies both "subject → assigned teacher" (Subject Management) and "teacher → assigned batches" (Teacher Management); a separate `teacher_subject_assignments` table would duplicate it.

### 3.7 `class_schedules` — `[R]` timetable (edited online; pulled so the teacher portal shows the timetable offline)

```
class_schedules                                TEN AUD SYNC SOFT
  class_id           uuid NOT NULL REFERENCES classes(id)
  section_id         uuid NOT NULL REFERENCES sections(id)
  batch_id           uuid NOT NULL REFERENCES batches(id)
  subject_id         uuid NOT NULL REFERENCES subjects(id)
  teacher_id         uuid NULL REFERENCES teachers(id)
  day_of_week        smallint NOT NULL          -- ISO 1..7; CHK 1..7
  start_time         time NOT NULL
  end_time           time NOT NULL              -- CHK start_time < end_time
  room               text NULL
-- FK fk_class_schedules_section_class: (section_id, class_id) REFERENCES sections(id, class_id)
-- EXCL excl_class_schedules_room_overlap: EXCLUDE USING gist (
--        institute_id WITH =, class_id WITH =, section_id WITH =, batch_id WITH =,
--        day_of_week WITH =, timerange(start_time, end_time) WITH &&) WHERE (deleted_at IS NULL)
-- EXCL excl_class_schedules_teacher_overlap: EXCLUDE USING gist (
--        teacher_id WITH =, day_of_week WITH =, timerange(start_time, end_time) WITH &&)
--        WHERE (teacher_id IS NOT NULL AND deleted_at IS NULL)
-- IDX: idx_class_schedules_institute_id_teacher_id (institute_id, teacher_id)
```

The two exclusion constraints (via `btree_gist`) make a section's period overlap and a teacher double-booking **database-impossible**, not just UI-checked. Prisma cannot express these; they live in hand-edited migration SQL (§15.3).

---

## 4. People domain

### 4.1 `students` — `[M]`

```
students                                       TEN AUD SYNC FHLC SOFT
  admission_no       text NULL                  -- server-allocated (ADR-3); NULL while offline-provisional
  full_name          text NOT NULL
  father_name        text NULL
  gender             gender NOT NULL            -- male|female|other
  date_of_birth      date NULL                  -- plain DATE (ADR-8)
  cnic_enc           text NULL                  -- AES-256-GCM ciphertext `v1.<kid>.<iv>.<tag>.<ct>` (04 §6.7)
  b_form_enc         text NULL                  -- same envelope; B-Form for minors
  cnic_hash          text NULL                  -- HMAC-SHA256 blind index over the normalized identity number (04 §6.7)
  address            text NULL
  city               text NULL
  photo_file_id      uuid NULL REFERENCES files(id)
  admission_date     date NOT NULL DEFAULT CURRENT_DATE
  status             student_status NOT NULL DEFAULT 'active'   -- active|inactive|alumni (mirrors enrollment; §14)
  emergency_phone_enc text NULL                 -- ciphertext (04 §6.7 phone set)
  emergency_notes    text NULL
-- IDX: uq_students_institute_id_admission_no UNIQUE (institute_id, admission_no)
--        WHERE admission_no IS NOT NULL AND deleted_at IS NULL
-- IDX: uq_students_institute_id_cnic_hash UNIQUE (institute_id, cnic_hash)
--        WHERE cnic_hash IS NOT NULL AND deleted_at IS NULL   -- offline-admission duplicate detection (07 §3.5)
--        via the blind index — deterministic reject on the second apply
-- IDX: idx_students_institute_id_status_full_name (institute_id, status, full_name)
-- IDX: idx_students_full_name_trgm GIN (full_name gin_trgm_ops)   -- fuzzy search; combined with institute filter
-- IDX: idx_students_institute_id_dob_month — expression index (institute_id, EXTRACT(MONTH FROM date_of_birth))
--        for the birthdays dashboard widget
```

CNIC/B-Form and phone columns follow 04 §6.7 (binding): plaintext identity numbers never touch the database — ciphertext columns for storage, HMAC blind-index columns for exact-match search/uniqueness, masked rendering everywhere except authorized edit forms.

### 4.2 `guardians` — `[M]` (1:N under student; see Open questions on sibling dedup)

```
guardians                                      TEN AUD SYNC FHLC SOFT
  student_id         uuid NOT NULL REFERENCES students(id)
  full_name          text NOT NULL
  relationship       guardian_relationship NOT NULL   -- father|mother|brother|sister|grandparent|uncle|aunt|other
  cnic_enc           text NULL                  -- ciphertext (04 §6.7)
  cnic_hash          text NULL                  -- blind index; non-unique — siblings duplicate guardian rows (Open question 3)
  occupation         text NULL
  is_primary         boolean NOT NULL DEFAULT false   -- primary contact for fees/SMS
  is_emergency_contact boolean NOT NULL DEFAULT false
-- IDX: idx_guardians_institute_id_student_id (institute_id, student_id)
-- IDX: uq_guardians_student_primary UNIQUE (student_id) WHERE is_primary AND deleted_at IS NULL
```

### 4.3 `student_phones` — `[M]` (SMS-first market: phones are the routing table for reminders)

```
student_phones                                 TEN AUD SYNC FHLC SOFT
  student_id         uuid NOT NULL REFERENCES students(id)
  guardian_id        uuid NULL REFERENCES guardians(id)   -- whose phone; NULL = student's own
  phone_enc          text NOT NULL              -- ciphertext (04 §6.7); E.164-normalized + Zod-validated before encryption
  phone_hash         text NOT NULL              -- HMAC blind index over the normalized E.164 value
  phone_last4        char(4) NOT NULL           -- plaintext display suffix for lists/exports ('03••-•••••12')
  label              text NULL                  -- "Father – Jazz"
  is_primary         boolean NOT NULL DEFAULT false
  sms_enabled        boolean NOT NULL DEFAULT true       -- per-number opt-out
-- IDX: idx_student_phones_institute_id_phone_hash (institute_id, phone_hash)  -- reverse lookup "who called?" (exact match)
-- IDX: idx_student_phones_student_id (student_id)
-- IDX: uq_student_phones_student_primary UNIQUE (student_id) WHERE is_primary AND deleted_at IS NULL
```

This table is the physical home of 04 §6.7's `guardians.phone_enc` — all guardian and student numbers live here (satellite modeling, §13), under the same enc + hash + last4 protection set. The earlier trigram GIN index on a plaintext number is gone: fuzzy matching is impossible over ciphertext and incompatible with the blind-index design. Reverse lookup ("who called?") is exact-match on `phone_hash` — the caller's number comes from a phone's call log and is exact by nature, so nothing of value is lost. The E.164 CHECK moves to the service layer (Zod), since the column now holds ciphertext.

### 4.4 `enrollments` — `[M]` (the class-section-batch triple; history = rows, not overwrites)

```
enrollments                                    TEN AUD SYNC FHLC SOFT
  student_id         uuid NOT NULL REFERENCES students(id)
  class_id           uuid NOT NULL REFERENCES classes(id)
  section_id         uuid NOT NULL REFERENCES sections(id)
  batch_id           uuid NOT NULL REFERENCES batches(id)
  roll_no            text NULL                  -- server-allocated; number_sequences kind 'roll:<class>:<section>:<batch>'
  status             enrollment_status NOT NULL DEFAULT 'active'  -- active|transferred|promoted|completed|withdrawn|struck_off
  enrolled_on        date NOT NULL DEFAULT CURRENT_DATE
  ended_on           date NULL
  end_reason         text NULL
-- FK fk_enrollments_section_class: (section_id, class_id) REFERENCES sections(id, class_id)
-- IDX: uq_enrollments_student_active UNIQUE (student_id) WHERE status = 'active' AND deleted_at IS NULL
-- IDX: uq_enrollments_roll UNIQUE (institute_id, class_id, section_id, batch_id, roll_no)
--        WHERE roll_no IS NOT NULL AND deleted_at IS NULL
-- IDX: idx_enrollments_group (institute_id, class_id, section_id, batch_id, status)  -- class register
-- IDX: idx_enrollments_student_id (student_id)
```

Enrollment history is the row set itself: promotion closes the old row (`status='promoted'`, `ended_on`) and inserts a new one for the next class/batch — no overwrites, so history requires no extra table. Mid-batch section/class transfer works the same way: the old row terminal-updates to `status='transferred'` and a new active row is created in the target group (07 §3.2 — the `transferred` enum value is that document's ratified expand-only amendment, 07 Open Q8). Exactly one `active` row per student is a partial unique constraint, which the sync rebase handler re-checks on apply (two offline admissions of the same student converge to one active enrollment + one `sync_conflicts` entry).

### 4.5 `student_subjects` — `[M]` (subject choices per enrollment)

```
student_subjects                               TEN AUD SYNC SOFT
  enrollment_id      uuid NOT NULL REFERENCES enrollments(id)
  subject_id         uuid NOT NULL REFERENCES subjects(id)
-- IDX: uq_student_subjects_enrollment_id_subject_id UNIQUE (enrollment_id, subject_id) WHERE deleted_at IS NULL
-- IDX: idx_student_subjects_institute_id_subject_id (institute_id, subject_id)
```

### 4.6 `student_notes` — `[O]` and `student_documents` — `[O]`

```
student_notes                                  TEN AUD SOFT
  student_id uuid NOT NULL REFERENCES students(id)
  body text NOT NULL
  is_pinned boolean NOT NULL DEFAULT false
-- IDX: idx_student_notes_student_id_created_at (student_id, created_at DESC)

student_documents                              TEN AUD SOFT
  student_id uuid NOT NULL REFERENCES students(id)
  file_id uuid NOT NULL REFERENCES files(id)
  kind document_kind NOT NULL                  -- b_form|cnic|photo|certificate|transfer_letter|other
  title text NOT NULL
-- IDX: idx_student_documents_student_id (student_id)
```

### 4.7 `teachers` — `[M]` (pulled only in admin bucket + teacher's own row; salary column never reaches receptionist devices per sync §5 scopes)

```
teachers                                       TEN AUD SYNC FHLC SOFT
  user_id            uuid NULL UNIQUE REFERENCES users(id)  -- portal login; NULL until provisioned
  employee_no        text NULL                  -- number_sequences kind 'employee'
  full_name          text NOT NULL
  gender             gender NOT NULL
  cnic_enc           text NULL                  -- ciphertext + blind index (04 §6.7)
  cnic_hash          text NULL
  phone_e164         text NULL                  -- staff contact; outside 04 §6.7's encrypted set
  address            text NULL
  photo_file_id      uuid NULL REFERENCES files(id)
  joining_date       date NOT NULL              -- plain DATE (ADR-8)
  experience_years   smallint NULL
  monthly_salary_paisa bigint NOT NULL DEFAULT 0   -- current salary; mirrors latest revision (§14)
  employment_status  employment_status NOT NULL DEFAULT 'active'  -- active|on_leave|resigned|terminated
-- IDX: uq_teachers_institute_id_employee_no UNIQUE (institute_id, employee_no)
--        WHERE employee_no IS NOT NULL AND deleted_at IS NULL
-- IDX: idx_teachers_institute_id_status (institute_id, employment_status)
```

### 4.8 Teacher satellite tables — all `[O]` (managed online; salary slips are `[R]` for the owner's device)

```
teacher_qualifications                         TEN AUD SOFT
  teacher_id uuid NOT NULL REFERENCES teachers(id)
  degree text NOT NULL, institution text NULL, year_completed smallint NULL, grade text NULL
-- IDX: idx_teacher_qualifications_teacher_id (teacher_id)

teacher_documents                              TEN AUD SOFT
  teacher_id uuid NOT NULL REFERENCES teachers(id)
  file_id uuid NOT NULL REFERENCES files(id)
  kind document_kind NOT NULL, title text NOT NULL
-- IDX: idx_teacher_documents_teacher_id (teacher_id)

teacher_performance_notes                      TEN AUD SOFT
  teacher_id uuid NOT NULL REFERENCES teachers(id)
  body text NOT NULL, rating smallint NULL      -- CHK rating BETWEEN 1 AND 5
-- IDX: idx_teacher_performance_notes_teacher_id_created_at (teacher_id, created_at DESC)

teacher_salary_revisions                       TEN AUD           -- append-only salary history
  teacher_id uuid NOT NULL REFERENCES teachers(id)
  effective_from date NOT NULL
  monthly_salary_paisa bigint NOT NULL          -- CHK >= 0
  reason text NULL, approved_by uuid NOT NULL
-- IDX: uq_teacher_salary_revisions_teacher_id_effective_from UNIQUE (teacher_id, effective_from)

salary_payslips                                TEN AUD SYNC      -- [R]: teacher pulls own slips
  teacher_id uuid NOT NULL REFERENCES teachers(id)
  period date NOT NULL                          -- first-of-month convention
  gross_paisa bigint NOT NULL, allowances_paisa bigint NOT NULL DEFAULT 0,
  deductions_paisa bigint NOT NULL DEFAULT 0, net_paisa bigint NOT NULL
  status payslip_status NOT NULL DEFAULT 'draft'   -- draft|approved|paid
  paid_at timestamptz NULL
  expense_voucher_id uuid NULL REFERENCES expense_vouchers(id)  -- links salary to the expense ledger
  pdf_file_id uuid NULL REFERENCES files(id)
-- CHK chk_salary_payslips_net: net_paisa = gross_paisa + allowances_paisa - deductions_paisa
-- IDX: uq_salary_payslips_teacher_id_period UNIQUE (teacher_id, period)
-- IDX: idx_salary_payslips_institute_id_period (institute_id, period)
```

---

## 5. Attendance domain — `[S]`

### 5.1 The representation decision: day-sheet + exception entries (per-student full rows **rejected**)

Two candidate shapes:

| | (a) One row per student per day | (b) Day sheet + exception entries (**chosen**) |
|---|---|---|
| "ONE record set per class-section per day" | Needs `GROUP BY` discipline or a synthetic header anyway | Native: one `attendance_sheets` row, `uq_…_date` constraint |
| Exception-based marking (requirement: default present, mark absentees only) | 40 rows/class/day, ~90% saying `present` | Only deviations stored (~10% of roster) |
| Sync payload (2G receptionist devices) | 40 rows × classes × days on every pull | Exception rows only |
| Concurrent offline markers | 2×40 row-level conflicts to merge | Sheet upsert on natural key + **union of exception sets**, per-entry HLC LWW — exactly sync-decision §6(S) |
| Monthly summary/report | Simple `COUNT(*)` | present = roster − exceptions; needs roster snapshot (below) |

(b) is also the shape the sync spec **mandates** (`attendance_sheets` + `attendance_entries`, named unique constraints, `attendance.markSheet` mutation) — so this section physicalizes it rather than debating it; the table above is the justification the task asked for. The one real weakness of (b) — "present count" is derived against a roster that can change after the fact (a student withdrawn in August would silently change July's derived attendance) — is closed by snapshotting `roster_count` on the sheet at marking time and computing per-student presence against enrollment rows *as of* `attendance_date` (enrollment history gives us `enrolled_on`/`ended_on` for free).

A correction back to "present" is an explicit `status='present'` **override entry**, never a deletion of the absence row — deletes don't propagate through per-entry HLC merge; an explicit newer entry wins everywhere (sync §6).

### 5.2 Tables (one mechanism for student **and** teacher attendance via `sheet_type`)

```
attendance_sheets                              TEN AUD SYNC
  sheet_type         attendance_sheet_type NOT NULL   -- student|teacher
  class_id           uuid NULL REFERENCES classes(id)
  section_id         uuid NULL REFERENCES sections(id)
  batch_id           uuid NULL REFERENCES batches(id)
  attendance_date    date NOT NULL              -- plain DATE (ADR-8)
  roster_count       smallint NULL              -- snapshot at first marking (student sheets)
  marked_by          uuid NOT NULL
  notes              text NULL
-- CHK chk_attendance_sheets_scope:
--   (sheet_type = 'student' AND class_id IS NOT NULL AND section_id IS NOT NULL AND batch_id IS NOT NULL)
--   OR (sheet_type = 'teacher' AND class_id IS NULL AND section_id IS NULL AND batch_id IS NULL)
-- IDX: uq_attendance_sheets_institute_id_class_id_section_id_batch_id_date
--        UNIQUE (institute_id, class_id, section_id, batch_id, attendance_date) WHERE sheet_type = 'student'
--        (name fixed by sync-decision §6)
-- IDX: uq_attendance_sheets_teacher_day UNIQUE (institute_id, attendance_date) WHERE sheet_type = 'teacher'
-- IDX: idx_attendance_sheets_institute_id_attendance_date (institute_id, attendance_date)

attendance_entries                             TEN AUD SYNC     -- hlc here is the per-entry LWW key (sync §6)
  sheet_id           uuid NOT NULL REFERENCES attendance_sheets(id)
  student_id         uuid NULL REFERENCES students(id)
  teacher_id         uuid NULL REFERENCES teachers(id)
  status             attendance_status NOT NULL   -- present|absent|late|leave|half_day ('present' = override)
  approval_status    text NULL                    -- 'pending'|'approved'|'rejected'; teacher leave-request flow only (07 §5.2)
  remarks            text NULL
-- CHK chk_attendance_entries_subject: (student_id IS NULL) <> (teacher_id IS NULL)
-- CHK chk_attendance_entries_approval_status: approval_status IS NULL
--        OR approval_status IN ('pending','approved','rejected')
-- IDX: uq_attendance_entries_sheet_id_student_id UNIQUE (sheet_id, student_id) WHERE student_id IS NOT NULL
-- IDX: uq_attendance_entries_sheet_id_teacher_id UNIQUE (sheet_id, teacher_id) WHERE teacher_id IS NOT NULL
-- IDX: idx_attendance_entries_institute_id_student_id (institute_id, student_id)  -- per-student history/calendar
```

No `SOFT` pack and no deletes: attendance is corrected in place (ADR-6). The teacher variant satisfies sync-decision's "(institute_id, teacher_id, date)" key through `uq_attendance_sheets_teacher_day` × `uq_attendance_entries_sheet_id_teacher_id` while keeping a single `attendance.markSheet` mutation path, one merge algorithm, and one set of report queries.

`approval_status` (ratified 07 amendment — 07 Open Q8, expand-only nullable column): a teacher's portal leave request is an entry on that day's teacher sheet with `status='leave'`, `approval_status='pending'`; admin approval/rejection (`attendance:approve`) flips it. Ordinary entries — including student `leave` entries, which are facts, not requests — carry NULL (07 §5.2).

### ER diagram — academic & people & attendance

```mermaid
erDiagram
  institutes ||--|| institute_settings : "has"
  institutes ||--o{ academic_sessions : ""
  academic_sessions ||--o{ batches : ""
  classes ||--o{ sections : ""
  users |o--o| teachers : "portal login"
  students ||--o{ guardians : ""
  students ||--o{ student_phones : ""
  guardians |o--o{ student_phones : "whose number"
  students ||--o{ enrollments : "history rows"
  classes ||--o{ enrollments : ""
  sections ||--o{ enrollments : ""
  batches ||--o{ enrollments : ""
  enrollments ||--o{ student_subjects : ""
  subjects ||--o{ student_subjects : ""
  teachers ||--o{ teacher_assignments : "scope root"
  subjects ||--o{ teacher_assignments : ""
  sections ||--o{ teacher_assignments : ""
  batches ||--o{ teacher_assignments : ""
  sections ||--o{ class_schedules : "timetable"
  subjects ||--o{ class_schedules : ""
  teachers |o--o{ class_schedules : ""
  attendance_sheets ||--o{ attendance_entries : "exceptions only"
  sections |o--o{ attendance_sheets : "student sheets"
  students |o--o{ attendance_entries : ""
  teachers |o--o{ attendance_entries : "teacher sheets"
  teachers ||--o{ teacher_salary_revisions : "history"
  teachers ||--o{ salary_payslips : ""

  students {
    uuid id PK
    text admission_no "server-allocated"
    text full_name
    date date_of_birth
    student_status status
  }
  enrollments {
    uuid id PK
    uuid student_id FK
    uuid class_id FK
    uuid section_id FK
    uuid batch_id FK
    text roll_no
    enrollment_status status
  }
  attendance_sheets {
    uuid id PK
    attendance_sheet_type sheet_type
    date attendance_date "UNIQUE per scope"
    smallint roster_count
  }
  attendance_entries {
    uuid id PK
    uuid sheet_id FK
    attendance_status status
    text hlc "per-entry LWW"
  }
```

---

## 6. Fee domain (highest-priority module)

Money flow: **structures** define what is charged → the monthly invoicing job materializes **invoices** (with discount/fine lines) → **payments** are append-only cash facts → **allocations** connect payments to invoices (partial and advance payments fall out of this join) → the **ledger view** is the union read.

### 6.1 `fee_structures` + `fee_structure_items` — `[R]` (effective-dated; edited online only — sync §6 exempts fee amounts from LWW)

```
fee_structures                                 TEN AUD SYNC SOFT
  name               text NOT NULL              -- "Matric Science 2026-27"
  class_id           uuid NULL REFERENCES classes(id)   -- NULL = institute-wide default
  batch_id           uuid NULL REFERENCES batches(id)
  effective_from     date NOT NULL              -- new pricing = new row, never UPDATE amounts
  superseded_by      uuid NULL REFERENCES fee_structures(id)
-- IDX: uq_fee_structures_scope UNIQUE (institute_id, class_id, batch_id, effective_from) WHERE deleted_at IS NULL
-- IDX: idx_fee_structures_institute_id_class_id (institute_id, class_id)

fee_structure_items                            TEN AUD SYNC SOFT
  fee_structure_id   uuid NOT NULL REFERENCES fee_structures(id)
  item_type          fee_item_type NOT NULL     -- monthly|admission|registration|exam|other
  label              text NOT NULL              -- "Tuition Fee"
  amount_paisa       bigint NOT NULL            -- CHK >= 0
  recurrence         fee_recurrence NOT NULL    -- monthly|one_time|annual
-- IDX: idx_fee_structure_items_fee_structure_id (fee_structure_id)
```

### 6.2 `student_fee_assignments` — `[R]` and `student_discounts` — `[R]`

```
student_fee_assignments                        TEN AUD SYNC SOFT
  enrollment_id      uuid NOT NULL REFERENCES enrollments(id)
  fee_structure_id   uuid NOT NULL REFERENCES fee_structures(id)
  notes              text NULL
-- IDX: uq_student_fee_assignments_enrollment UNIQUE (enrollment_id) WHERE deleted_at IS NULL

student_discounts                              TEN AUD SYNC SOFT   -- creation/approval online-only (fees:approve)
  student_id         uuid NOT NULL REFERENCES students(id)
  kind               discount_kind NOT NULL     -- percent|fixed
  percent_bp         int NULL                   -- CHK 0..10000; exactly one of the two value columns
  amount_paisa       bigint NULL
  applies_to         fee_item_type NULL         -- NULL = all items
  reason             discount_reason NOT NULL   -- scholarship|sibling|staff_child|financial_aid|other
  reason_note        text NULL
  approved_by        uuid NOT NULL              -- admin (fees:approve)
  effective_from     date NOT NULL
  effective_to       date NULL
-- CHK chk_student_discounts_value: (kind='percent') = (percent_bp IS NOT NULL) AND (kind='fixed') = (amount_paisa IS NOT NULL)
-- IDX: idx_student_discounts_institute_id_student_id (institute_id, student_id)
```

A student may hold several concurrent discounts (sibling + scholarship); the invoicing job applies them in deterministic order (percent first, then fixed, half-up rounding per ADR-7) and stores the result as invoice lines — derived amounts are stored at derivation, never recomputed.

### 6.3 `late_fee_rules` — `[R]`

```
late_fee_rules                                 TEN AUD SYNC SOFT
  name               text NOT NULL
  class_id           uuid NULL                  -- NULL = institute default
  grace_days         smallint NOT NULL DEFAULT 0
  kind               late_fee_kind NOT NULL     -- fixed|per_day|percent
  amount_paisa       bigint NULL                -- fixed / per-day amount
  percent_bp         int NULL                   -- of overdue balance
  cap_paisa          bigint NULL                -- max fine per invoice
  is_active          boolean NOT NULL DEFAULT true
-- CHK chk_late_fee_rules_value: (kind='percent') = (percent_bp IS NOT NULL) AND (kind<>'percent') = (amount_paisa IS NOT NULL)
-- IDX: idx_late_fee_rules_institute_id (institute_id) WHERE is_active
```

### 6.4 `fee_invoices` + `fee_invoice_items` — `[R]` (server-generated only; sync category R per sync §4)

```
fee_invoices                                   TEN AUD SYNC
  student_id         uuid NOT NULL REFERENCES students(id)
  enrollment_id      uuid NOT NULL REFERENCES enrollments(id)
  invoice_no         text NOT NULL              -- number_sequences kind 'invoice' (online allocation — no offline creation)
  period             date NULL                  -- first-of-month for monthly invoices; NULL for ad-hoc (admission/exam)
  due_date           date NOT NULL              -- plain DATE (ADR-8)
  gross_paisa        bigint NOT NULL            -- sum of charge lines
  discount_paisa     bigint NOT NULL DEFAULT 0
  fine_paisa         bigint NOT NULL DEFAULT 0
  net_paisa          bigint NOT NULL            -- CHK net = gross - discount + fine
  paid_paisa         bigint NOT NULL DEFAULT 0  -- DENORMALIZED; maintained with allocations in one tx (§14)
  status             fee_invoice_status NOT NULL DEFAULT 'issued'  -- issued|partially_paid|paid|cancelled
-- IDX: uq_fee_invoices_institute_id_invoice_no UNIQUE (institute_id, invoice_no)
-- IDX: uq_fee_invoices_student_period UNIQUE (student_id, period) WHERE period IS NOT NULL AND status <> 'cancelled'
-- IDX: idx_fee_invoices_institute_id_status_due_date (institute_id, status, due_date)   -- defaulters / overdue job
-- IDX: idx_fee_invoices_institute_id_student_id (institute_id, student_id)

fee_invoice_items                              TEN AUD SYNC
  invoice_id         uuid NOT NULL REFERENCES fee_invoices(id)
  line_type          invoice_line_type NOT NULL -- charge|discount|fine
  label              text NOT NULL
  amount_paisa       bigint NOT NULL            -- always positive; sign is implied by line_type
  structure_item_id  uuid NULL REFERENCES fee_structure_items(id)
  discount_id        uuid NULL REFERENCES student_discounts(id)
  late_fee_rule_id   uuid NULL REFERENCES late_fee_rules(id)
-- IDX: idx_fee_invoice_items_invoice_id (invoice_id)
```

"Overdue" is **not** a stored status — it is `status IN ('issued','partially_paid') AND due_date < today(institute_tz)`; storing it would demand a daily fleet-wide row rewrite that pollutes the sync pull with no information.

### 6.5 `fee_payments` — `[F]` append-only cash facts (the receipt **is** this row)

```
fee_payments                                   TEN AUD SYNC      -- NO SOFT: void-only (ADR-6); DELETE revoked (§1.3)
  student_id         uuid NOT NULL REFERENCES students(id)
  intended_invoice_id uuid NULL REFERENCES fee_invoices(id)  -- capture-time hint; allocations are authoritative
  amount_paisa       bigint NOT NULL            -- CHK amount_paisa > 0; column NOT in the UPDATE grant list
  method             payment_method NOT NULL    -- cash|bank_transfer|jazzcash|easypaisa|cheque|card|other
  method_ref         text NULL                  -- txn id / cheque no
  status             payment_status NOT NULL DEFAULT 'confirmed'  -- confirmed|held|voided
  receipt_no         text NULL                  -- OFFICIAL number; NULL while status='held' (sync §6 G1)
  provisional_receipt_no text NULL              -- 'PRV-K7QX-000123' (sync §6 format; searchable alias)
  collected_at       timestamptz NOT NULL       -- client-declared capture instant
  recorded_at        timestamptz NOT NULL DEFAULT now()  -- server apply instant (financial ordering clock, sync §9)
  device_id          uuid NULL REFERENCES sync_devices(id)
  held_reason        text NULL                  -- 'FEE_POSSIBLE_DUPLICATE'
  held_resolved_by   uuid NULL
  held_resolved_at   timestamptz NULL
  notes              text NULL
-- IDX: uq_fee_payments_institute_id_receipt_no UNIQUE (institute_id, receipt_no) WHERE receipt_no IS NOT NULL
-- IDX: idx_fee_payments_institute_id_student_id_recorded_at (institute_id, student_id, recorded_at DESC)
-- IDX: idx_fee_payments_institute_id_recorded_at (institute_id, recorded_at)   -- daily collection / dashboard
-- IDX: idx_fee_payments_provisional (institute_id, provisional_receipt_no) WHERE provisional_receipt_no IS NOT NULL
-- IDX: idx_fee_payments_held (institute_id) WHERE status = 'held'              -- admin resolution queue
```

There is **no separate `receipts` table**: a receipt is the rendering of a confirmed payment row (`receipt_no`, amounts, allocations). A receipts table would duplicate every column and create a second thing to keep gapless.

### 6.6 `payment_allocations` — `[R]` (server-written when payments apply to invoices; pulled for ledger display)

```
payment_allocations                            TEN AUD SYNC      -- append-only; rows removed only by void compensation
  payment_id         uuid NOT NULL REFERENCES fee_payments(id)
  invoice_id         uuid NOT NULL REFERENCES fee_invoices(id)
  amount_paisa       bigint NOT NULL            -- CHK > 0
-- IDX: uq_payment_allocations_payment_id_invoice_id UNIQUE (payment_id, invoice_id)
-- IDX: idx_payment_allocations_invoice_id (invoice_id)
```

**Advance payments need no `student_credits` table.** A student's credit balance ≡ `SUM(confirmed payments) − SUM(allocations)` — an unallocated remainder. When the next invoice is generated, the invoicing job allocates from open remainders oldest-first (in the same transaction). This keeps money single-sourced and append-only; a parallel credits ledger was rejected because it is a second balance that can disagree with the first (the sync spec's G1 graft already removed the one flow that wanted it).

### 6.7 `payment_voids` — `[F]` compensating facts (table name fixed by sync-decision §4)

```
payment_voids                                  TEN AUD SYNC      -- online-only creation (fees:approve, admin)
  payment_id         uuid NOT NULL REFERENCES fee_payments(id)
  reason             text NOT NULL
  approved_by        uuid NOT NULL
-- IDX: uq_payment_voids_payment_id UNIQUE (payment_id)
```

Voiding sets `fee_payments.status='voided'` (denormalized flag in the same tx) and deletes the payment's allocations while decrementing `fee_invoices.paid_paisa` — the void row is the auditable fact; the receipt number is **retained** on the voided payment (gapless book: a voided receipt is a struck-through page, not a missing one).

### 6.8 `number_sequences` — shape fixed by ADR-3 / sync §3.2

```
number_sequences
  institute_id       uuid NOT NULL REFERENCES institutes(id)
  kind               text NOT NULL              -- 'receipt'|'invoice'|'admission'|'voucher'|'employee'|'test'|'roll:<c>:<s>:<b>'
  prefix             text NOT NULL              -- 'RCP-2026-'
  next_value         bigint NOT NULL DEFAULT 1
  pad_width          smallint NOT NULL DEFAULT 6
-- PK (institute_id, kind); allocated via UPDATE … RETURNING inside the owning tx (ADR-3)
```

`kind` is a text discriminator so scoped sequences (per-class roll numbers, per-year receipt books via prefix rotation) need no schema change.

### 6.9 Student ledger — a SQL view, not a table

```sql
CREATE VIEW student_ledger_entries AS  -- read-only; offline ledger is computed in Dexie from the same rows
SELECT institute_id, student_id, id AS entry_id, 'invoice' AS entry_type,
       created_at AS occurred_at, net_paisa AS debit_paisa, 0 AS credit_paisa, invoice_no AS ref
FROM fee_invoices WHERE status <> 'cancelled'
UNION ALL
SELECT institute_id, student_id, id, 'payment', recorded_at, 0, amount_paisa, receipt_no
FROM fee_payments WHERE status = 'confirmed';
```

Running balance is a window function at query time. The view is created in raw migration SQL and exposed to Prisma via the `views` preview feature (§15).

### 6.10 Late-fee applications & defaulter follow-ups — `[O]` (ratified 08 amendments — 08 Open questions #2)

```
late_fee_applications                          TEN AUD           -- apply-late-fees job idempotency ledger (08 §1.9)
  invoice_id         uuid NOT NULL REFERENCES fee_invoices(id)
  rule_id            uuid NOT NULL REFERENCES late_fee_rules(id)
  applied_on         date NOT NULL              -- civil date in institute tz (ADR-8)
  item_id            uuid NOT NULL REFERENCES fee_invoice_items(id)   -- the `fine` line this application created
-- IDX: uq_late_fee_applications_invoice_id_rule_id_applied_on UNIQUE (invoice_id, rule_id, applied_on)
--        -- the job's daily idempotency key (08 §1.9): `per_day` rules add one line per elapsed day;
--        -- `fixed`/`percent` rules apply once ever

fee_follow_ups                                 TEN AUD           -- defaulter promise-to-pay notes (08 §1.9)
  student_id         uuid NOT NULL REFERENCES students(id)
  note               text NOT NULL
  promised_on        date NULL                  -- promise-to-pay date; feeds the defaulters screen + aging export
-- IDX: idx_fee_follow_ups_institute_id_student_id (institute_id, student_id, created_at DESC)
```

Both are category **O** per 08 §0.4 — the late-fee job and the defaulter screen are online-only surfaces; the fine lines themselves still reach offline devices as `fee_invoice_items` on pulled invoices, so nothing offline-visible depends on these tables.

### 6.11 `finance_periods` — `[R]` (monthly close, shared with expenses — 08 §2.2; ratified 08 amendment)

```
finance_periods                                TEN AUD SYNC
  period             date NOT NULL              -- first-of-month (institute tz, ADR-8)
  status             text NOT NULL DEFAULT 'open'   -- CHK IN ('open','closed')
  closed_by          uuid NULL
  closed_at          timestamptz NULL
-- IDX: uq_finance_periods_institute_id_period UNIQUE (institute_id, period)
```

Category **R** (08 §0.4): pulled into the receptionist/admin buckets so the client-side closed-period guard works offline (08 §1.11). One close covers fees **and** expenses (08 §2.2 — service `src/server/services/finance-periods.ts`): backdated online writes into a closed period reject (`FEE_PERIOD_CLOSED`/`EXP_PERIOD_CLOSED`); sync-applied cash facts post to the open period instead (08 §1.12). Admin may reopen only the **latest** closed period (audited); rows are never deleted — no `SOFT` pack, reopen flips `status` back to `'open'`.

### ER diagram — finance

```mermaid
erDiagram
  fee_structures ||--o{ fee_structure_items : ""
  classes |o--o{ fee_structures : "scope"
  batches |o--o{ fee_structures : "scope"
  enrollments ||--o| student_fee_assignments : ""
  fee_structures ||--o{ student_fee_assignments : ""
  students ||--o{ student_discounts : ""
  students ||--o{ fee_invoices : ""
  fee_invoices ||--o{ fee_invoice_items : "charge/discount/fine"
  student_discounts |o--o{ fee_invoice_items : "provenance"
  late_fee_rules |o--o{ fee_invoice_items : "provenance"
  students ||--o{ fee_payments : "append-only"
  fee_payments ||--o{ payment_allocations : ""
  fee_invoices ||--o{ payment_allocations : "partial/advance"
  fee_payments ||--o| payment_voids : "compensating"
  fee_invoices ||--o{ late_fee_applications : "job idempotency"
  late_fee_rules ||--o{ late_fee_applications : ""
  fee_invoice_items |o--o| late_fee_applications : "fine line"
  students ||--o{ fee_follow_ups : "promise to pay"
  finance_periods ||--o| monthly_finance_summaries : "snapshot at close"
  expense_categories ||--o{ expense_vouchers : ""
  recurring_expense_templates |o--o{ expense_vouchers : "generates"
  expense_vouchers ||--o{ expense_attachments : ""
  files ||--o{ expense_attachments : ""
  teachers ||--o{ salary_payslips : ""
  salary_payslips }o--o| expense_vouchers : "paid via"

  fee_payments {
    uuid id PK
    bigint amount_paisa "frozen by grants"
    payment_status status "confirmed|held|voided"
    text receipt_no "gapless, NULL while held"
    text provisional_receipt_no "PRV-K7QX-000123"
  }
  fee_invoices {
    uuid id PK
    date period "uq per student"
    date due_date
    bigint net_paisa
    bigint paid_paisa "denormalized"
    fee_invoice_status status
  }
  payment_allocations {
    uuid id PK
    uuid payment_id FK
    uuid invoice_id FK
    bigint amount_paisa
  }
  finance_periods {
    uuid id PK
    date period "uq per institute"
    text status "open|closed"
  }
```

---

## 7. Expense domain

### 7.1 `expense_categories` — `[R]` (10 system categories seeded per institute + custom)

```
expense_categories                             TEN AUD SYNC SOFT
  name               text NOT NULL              -- "Teacher Salary", "Rent", …
  is_system          boolean NOT NULL DEFAULT false   -- seeded rows: rename allowed, delete blocked in service layer
-- IDX: uq_expense_categories_institute_id_name UNIQUE (institute_id, name) WHERE deleted_at IS NULL
```

### 7.2 `expense_vouchers` — `[F]` append-only (offline-writable by receptionist/admin per sync §4)

```
expense_vouchers                               TEN AUD SYNC      -- NO SOFT; DELETE revoked (§1.3)
  category_id        uuid NOT NULL REFERENCES expense_categories(id)
  voucher_no         text NULL                  -- number_sequences kind 'voucher'; NULL while offline-provisional
  provisional_voucher_no text NULL              -- same provisional mechanism as receipts (sync spec owns format)
  amount_paisa       bigint NOT NULL            -- CHK > 0; frozen by column grants like fee_payments
  expense_date       date NOT NULL              -- civil date (ADR-8)
  payee_name         text NULL
  method             payment_method NOT NULL
  method_ref         text NULL
  description        text NULL
  recurring_template_id uuid NULL REFERENCES recurring_expense_templates(id)
  status             voucher_status NOT NULL DEFAULT 'recorded'  -- recorded|approved|voided (08 §2.2)
  approved_by        uuid NULL                  -- admin (expenses:approve); approval is online-only
  approved_at        timestamptz NULL
  voided_at          timestamptz NULL
  voided_by          uuid NULL                  -- admin (expenses:approve); voids are online-only (sync §10)
  void_reason        text NULL
  device_id          uuid NULL REFERENCES sync_devices(id)
-- IDX: uq_expense_vouchers_institute_id_voucher_no UNIQUE (institute_id, voucher_no) WHERE voucher_no IS NOT NULL
-- IDX: idx_expense_vouchers_institute_id_expense_date (institute_id, expense_date)   -- monthly report/chart
-- IDX: idx_expense_vouchers_institute_id_category_id_expense_date (institute_id, category_id, expense_date)
-- IDX: idx_expense_vouchers_recorded (institute_id) WHERE status = 'recorded'   -- approval queue / monthly-close gate
```

Voucher voids get in-row columns rather than a `payment_voids`-style table: voids are online-only single events with no sync-mutation identity to preserve; the audit trail lives in `audit_logs`. (Payments get a real table because sync-decision §4 names `payment_voids` as an F-category entity.)

**Approval workflow (ADR-5: `A` on Expenses = approve vouchers; 08 §2.2).** Vouchers land as `recorded`; admin `approveVoucher` (`expenses:approve`, 03 §10.2) moves them to `approved`. Approval is a **review gate, not a spend gate** — the cash left regardless, so charts/P&L count `recorded + approved`, but the monthly close requires zero `recorded` vouchers in the period. The `status`/`approved_by`/`approved_at` columns are in the UPDATE grant list; `amount_paisa` and identity columns stay frozen (§1.3).

### 7.3 `recurring_expense_templates` — `[O]` and `expense_attachments` — `[O]`

```
recurring_expense_templates                    TEN AUD SOFT
  category_id uuid NOT NULL REFERENCES expense_categories(id)
  label text NOT NULL, amount_paisa bigint NOT NULL,
  frequency recurrence_frequency NOT NULL      -- monthly|quarterly|yearly
  day_of_month smallint NOT NULL DEFAULT 1     -- CHK 1..28
  is_active boolean NOT NULL DEFAULT true
  last_generated_period date NULL              -- idempotency watermark for the generator job
-- IDX: idx_recurring_expense_templates_institute_id (institute_id) WHERE is_active

expense_attachments                            TEN AUD
  voucher_id uuid NOT NULL REFERENCES expense_vouchers(id)
  file_id uuid NOT NULL REFERENCES files(id)
-- IDX: idx_expense_attachments_voucher_id (voucher_id)
```

The monthly job (`src/server/jobs/`) generates a voucher per active template where `last_generated_period < current period`, advancing the watermark in the same transaction — crash-safe, no duplicates.

### 7.4 `monthly_finance_summaries` — `[O]` (written at monthly close — 08 §2.2; ratified 08 amendment, 08 Open questions #2)

```
monthly_finance_summaries                      TEN AUD
  period             date NOT NULL              -- first-of-month (institute tz, ADR-8)
  fees_billed_paisa  bigint NOT NULL
  fees_collected_paisa bigint NOT NULL
  fees_outstanding_paisa bigint NOT NULL
  expense_total_paisa bigint NOT NULL
  expense_by_category jsonb NOT NULL DEFAULT '{}'   -- {categoryId: paisa}
  net_paisa          bigint NOT NULL
  computed_at        timestamptz NOT NULL
-- IDX: uq_monthly_finance_summaries_institute_id_period UNIQUE (institute_id, period)
```

The **one** materialized aggregate in the schema — a deliberate exception to §14's rejection of dashboard aggregate tables: a closed `finance_periods` month is immutable, so P&L/revenue-trend reports read this snapshot instead of rescanning a year of vouchers (08 §7.1). Written in the monthly-close transaction; rewritten only if the latest period is reopened and re-closed (08 §2.2). Category **O** (08 §0.4): online-only reporting, never mirrored.

---

## 8. Announcements — `[R]` (creation/scheduling online-only; pulled for offline reading per sync §5 buckets)

```
announcements                                  TEN AUD SYNC SOFT
  title              text NOT NULL
  body               text NOT NULL
  status             announcement_status NOT NULL DEFAULT 'draft'  -- draft|scheduled|published|expired|cancelled
  publish_at         timestamptz NULL           -- scheduling
  expires_at         timestamptz NULL           -- expiry (requirement)
  send_sms           boolean NOT NULL DEFAULT false
  approved_by        uuid NULL                  -- announcements:approve for scheduled send (ADR-5)
-- IDX: idx_announcements_institute_id_status_publish_at (institute_id, status, publish_at)

announcement_targets                           TEN AUD SYNC
  announcement_id    uuid NOT NULL REFERENCES announcements(id)
  target_type        announcement_target_type NOT NULL  -- all_students|class|section|batch|teachers|parents
  class_id           uuid NULL REFERENCES classes(id)
  section_id         uuid NULL REFERENCES sections(id)
  batch_id           uuid NULL REFERENCES batches(id)
-- CHK chk_announcement_targets_scope: scope columns NULL unless target_type requires them
-- IDX: idx_announcement_targets_announcement_id (announcement_id)

announcement_reads                                               -- [O]; read tracking for logged-in users (08 §3.3;
                                                                 --   ratified 08 amendment, 08 Open questions #2)
  institute_id       uuid NOT NULL REFERENCES institutes(id)     -- RLS + tenant-first rule (§14 row 1)
  announcement_id    uuid NOT NULL REFERENCES announcements(id)
  user_id            uuid NOT NULL REFERENCES users(id)
  read_at            timestamptz NOT NULL DEFAULT now()
-- PK (announcement_id, user_id)               -- fire-and-forget upsert from staff/teacher views; re-reads are no-ops
```

Targets stay **symbolic** (a class id, not a materialized student list): the pull-bucket predicate resolves membership at sync time, and SMS fan-out resolves recipients at send time into `notifications` rows (§10) — which are the actual record of who was contacted. `announcement_reads` covers only logged-in staff/teacher reads (detail page "read %"); parent "reads" are proxied by SMS delivery receipts in 09's tables and are labelled "delivered", never "read" (08 §3.3).

---

## 9. Assessment domain (question bank `[O]`, sessions/tests `[R]`, marks `[S]`)

### 9.1 Question bank — `[O]` (online-only per sync §10, including AI generation)

```
topics                                         TEN AUD SOFT
  subject_id uuid NOT NULL REFERENCES subjects(id)
  class_id uuid NULL REFERENCES classes(id)     -- optional grade scoping
  name text NOT NULL
-- IDX: uq_topics_subject_id_class_id_name UNIQUE (subject_id, class_id, name) WHERE deleted_at IS NULL

questions                                      TEN AUD SOFT
  subject_id         uuid NOT NULL REFERENCES subjects(id)
  topic_id           uuid NULL REFERENCES topics(id)
  question_type      question_type NOT NULL     -- mcq|short|long|true_false
  difficulty         difficulty NOT NULL        -- easy|medium|hard
  body               text NOT NULL
  stem_normalized    text NOT NULL              -- lowercased, punctuation/digit-normalized body; maintained by the service (10 §5/§6)
  correct_boolean    boolean NULL               -- true_false answers
  model_answer       text NULL                  -- short/long answer key
  default_marks      smallint NOT NULL DEFAULT 1
  source             question_source NOT NULL DEFAULT 'manual'   -- manual|ai
  usage_count        int NOT NULL DEFAULT 0     -- paper generators weight inversely (08 §4.1); bumped at paper finalize
  last_used_at       timestamptz NULL           -- "not used in the last N days" exclusion (08 §4.1, 10 §3.1)
-- CHK chk_questions_tf_answer: (question_type = 'true_false') = (correct_boolean IS NOT NULL)
-- IDX: idx_questions_bank (institute_id, subject_id, topic_id, difficulty, question_type)  -- random-paper selector
-- IDX: idx_questions_institute_id_created_by (institute_id, created_by)   -- teacher "own questions" scope (ADR-5)
-- IDX: idx_questions_stem_normalized_trgm GIN (stem_normalized gin_trgm_ops)   -- AI draft dedup (10 §5 rung 4)

question_options                               TEN AUD             -- MCQ only
  question_id uuid NOT NULL REFERENCES questions(id)
  body text NOT NULL, is_correct boolean NOT NULL DEFAULT false, sort_order smallint NOT NULL
-- IDX: uq_question_options_question_id_sort_order UNIQUE (question_id, sort_order)
```

### 9.2 Papers — `[O]`

```
papers                                         TEN AUD SOFT
  subject_id         uuid NOT NULL REFERENCES subjects(id)
  class_id           uuid NOT NULL REFERENCES classes(id)
  title              text NOT NULL
  generation         paper_source NOT NULL      -- manual|random|ai
  generation_meta    jsonb NOT NULL DEFAULT '{}'   -- random criteria / AI prompt+model+tokens (audit of AI output)
  total_marks        smallint NOT NULL
  duration_minutes   smallint NOT NULL
  status             paper_status NOT NULL DEFAULT 'draft'   -- draft|finalized|archived
  pdf_file_id        uuid NULL REFERENCES files(id)
  answer_key_file_id uuid NULL REFERENCES files(id)
-- IDX: idx_papers_institute_id_subject_id_class_id (institute_id, subject_id, class_id)

paper_questions                                TEN AUD
  paper_id uuid NOT NULL REFERENCES papers(id)
  question_id uuid NOT NULL REFERENCES questions(id)
  section_label text NULL                       -- "Section B — Short Questions"
  sort_order smallint NOT NULL
  marks_override smallint NULL
-- IDX: uq_paper_questions_paper_id_question_id UNIQUE (paper_id, question_id)
-- IDX: uq_paper_questions_paper_id_sort_order UNIQUE (paper_id, sort_order)
```

Papers snapshot nothing: a finalized paper's PDF is the frozen artifact (`pdf_file_id`); editing a question after finalization does not alter issued PDFs.

### 9.3 Grading — `[R]` (pulled so offline marks entry can show grades; edited online only, sync §10)

```
grading_schemes                                TEN AUD SYNC SOFT
  name text NOT NULL, is_default boolean NOT NULL DEFAULT false
-- IDX: uq_grading_schemes_default UNIQUE (institute_id) WHERE is_default AND deleted_at IS NULL

grading_scheme_bands                           TEN AUD SYNC
  grading_scheme_id uuid NOT NULL REFERENCES grading_schemes(id)
  min_percent_bp int NOT NULL                   -- 8000 = 80.00%
  max_percent_bp int NOT NULL                   -- CHK min <= max, 0..10000
  grade text NOT NULL                           -- "A+"
  remarks text NULL                             -- "Outstanding"
-- IDX: uq_grading_scheme_bands_scheme_min UNIQUE (grading_scheme_id, min_percent_bp)
```

### 9.4 `test_sessions` and `tests` — `[R]` (created online; pulled into teacher/admin devices)

```
test_sessions                                  TEN AUD SYNC SOFT
  academic_session_id uuid NOT NULL REFERENCES academic_sessions(id)
  name               text NOT NULL              -- "July Monthly Test"
  session_type       test_session_type NOT NULL -- monthly|mid_term|final|custom
  grading_scheme_id  uuid NOT NULL REFERENCES grading_schemes(id)
  start_date         date NOT NULL
  end_date           date NOT NULL
  status             test_session_status NOT NULL DEFAULT 'draft' -- draft|scheduled|ongoing|completed|published
  published_by       uuid NULL                  -- marks:approve (ADR-5)
  published_at       timestamptz NULL
-- IDX: idx_test_sessions_institute_id_academic_session_id (institute_id, academic_session_id, start_date)

tests                                          TEN AUD SYNC SOFT
  test_session_id    uuid NOT NULL REFERENCES test_sessions(id)
  test_no            text NULL                  -- number_sequences kind 'test' (ADR-3)
  subject_id         uuid NOT NULL REFERENCES subjects(id)
  class_id           uuid NOT NULL REFERENCES classes(id)
  section_id         uuid NULL REFERENCES sections(id)   -- NULL = all sections of the class
  batch_id           uuid NOT NULL REFERENCES batches(id)
  teacher_id         uuid NULL REFERENCES teachers(id)   -- invigilator/marker
  paper_id           uuid NULL REFERENCES papers(id)
  test_date          date NOT NULL              -- plain DATE (ADR-8)
  duration_minutes   smallint NOT NULL
  total_marks        smallint NOT NULL          -- CHK > 0
  passing_marks      smallint NULL
-- IDX: uq_tests_session_subject_group UNIQUE (test_session_id, subject_id, class_id, section_id, batch_id)
--        WHERE deleted_at IS NULL              -- guarantees the mark_entries natural key below is unambiguous
-- IDX: idx_tests_institute_id_test_date (institute_id, test_date)   -- "upcoming tests" widget
```

### 9.5 `mark_entries` — `[S]` (offline marks entry; per-cell merge per sync §6)

```
mark_entries                                   TEN AUD SYNC      -- hlc = per-cell LWW key; no SOFT (corrected in place)
  test_id            uuid NOT NULL REFERENCES tests(id)
  test_session_id    uuid NOT NULL REFERENCES test_sessions(id)  -- DENORMALIZED from test (sync natural key, §14)
  subject_id         uuid NOT NULL REFERENCES subjects(id)       -- DENORMALIZED from test
  student_id         uuid NOT NULL REFERENCES students(id)
  obtained_marks     smallint NULL              -- CHK 0 <= obtained_marks; NULL when absent
  is_absent          boolean NOT NULL DEFAULT false
  remarks            text NULL
  entered_by         uuid NOT NULL
-- CHK chk_mark_entries_absent: is_absent = (obtained_marks IS NULL)
-- IDX: uq_mark_entries_test_session_id_student_id_subject_id UNIQUE (test_session_id, student_id, subject_id)
--        -- exactly the sync-decision §6 merge key
-- IDX: idx_mark_entries_test_id (test_id)
-- IDX: idx_mark_entries_institute_id_student_id (institute_id, student_id)   -- result history
```

Marks are **whole integers** (`smallint`); fractional marks were rejected to keep the no-Decimal rule — if half-marks become a requirement, the migration is `obtained_marks_centi int` (×100), never `NUMERIC` (see Open questions). `obtained_marks <= total_marks` is validated in the service/rebase handler (cross-table CHECKs are not possible; a trigger would violate §1.3).

### 9.6 `report_cards` — `[O]` (generated + published online; PDFs are the artifact)

```
report_cards                                   TEN AUD SOFT
  test_session_id    uuid NOT NULL REFERENCES test_sessions(id)
  student_id         uuid NOT NULL REFERENCES students(id)
  enrollment_id      uuid NOT NULL REFERENCES enrollments(id)
  total_obtained     int NOT NULL
  total_maximum      int NOT NULL
  percent_bp         int NOT NULL               -- half-up at derivation (ADR-7 discipline)
  grade              text NOT NULL
  rank_in_section    smallint NULL              -- position; computed at publish over the section cohort
  remarks            text NULL
  snapshot           jsonb NOT NULL             -- frozen per-subject lines at publish (see §14)
  published_at       timestamptz NULL
  pdf_file_id        uuid NULL REFERENCES files(id)
-- IDX: uq_report_cards_test_session_id_student_id UNIQUE (test_session_id, student_id)
-- IDX: idx_report_cards_institute_id_student_id (institute_id, student_id)   -- result history screen
```

### 9.7 AI generation tables — `[O]` (definitions owned by 10 §6; physicalized here)

```
ai_generations                                 TEN AUD          -- one row per AI call: reproducibility + cost telemetry
  requested_by       uuid NOT NULL REFERENCES users(id)
  mode               text NOT NULL              -- CHK IN ('select','draft')
  channel            text NOT NULL              -- CHK IN ('interactive','batch')
  model              text NOT NULL              -- exact model id used
  status             text NOT NULL              -- CHK IN ('queued','running','succeeded','failed','fell_back')
  subject_id         uuid NOT NULL REFERENCES subjects(id)
  class_id           uuid NOT NULL REFERENCES classes(id)
  test_session_id    uuid NULL REFERENCES test_sessions(id)
  constraints        jsonb NOT NULL             -- the validated request (reproducibility)
  candidate_question_ids uuid[] NULL            -- SELECT: exact catalog sent
  prompt_version     text NOT NULL              -- 'system.v2'
  result             jsonb NULL                 -- validated output (paper layout | draft id list)
  error_code         text NULL                  -- QBK_* / RATE_* code on failure
  batch_id           text NULL
  batch_custom_id    text NULL
  input_tokens int NULL, output_tokens int NULL, cache_read_tokens int NULL, cache_write_tokens int NULL
  cost_usd_micros    bigint NULL                -- integer micro-USD provider telemetry; never a ledger amount (10 §6)
-- IDX: idx_ai_generations_institute_id_created_at (institute_id, created_at DESC)

ai_question_drafts                             TEN AUD          -- review queue; a draft never reaches a paper without approval
  generation_id      uuid NOT NULL REFERENCES ai_generations(id)
  subject_id         uuid NULL REFERENCES subjects(id)
  topic_id           uuid NULL REFERENCES topics(id)
  question_type      text NULL, difficulty text NULL, marks_suggested int NULL
  stem               text NULL
  options            jsonb NULL
  answer_key         jsonb NOT NULL
  status             text NOT NULL DEFAULT 'pending'   -- CHK IN ('pending','approved','rejected')
  similar_question_id uuid NULL REFERENCES questions(id)   -- trigram dedup flag + score
  similarity         real NULL
  approved_question_id uuid NULL REFERENCES questions(id)  -- set on approval (source='ai' provenance)
  reviewed_by uuid NULL, reviewed_at timestamptz NULL, review_note text NULL
-- IDX: idx_ai_question_drafts_institute_id_status (institute_id, status) WHERE status = 'pending'

ai_usage_monthly                                                -- per-institute quota ledger (10 §8)
  institute_id       uuid NOT NULL REFERENCES institutes(id)
  month              date NOT NULL              -- first-of-month, institute timezone (ADR-8)
  generations        int NOT NULL DEFAULT 0
  input_tokens bigint NOT NULL DEFAULT 0, output_tokens bigint NOT NULL DEFAULT 0
  cost_usd_micros    bigint NOT NULL DEFAULT 0
-- PK (institute_id, month); updated in the same tx as the ai_generations row
```

The quota knobs these tables are checked against (`ai_enabled`, `ai_select_model`, `ai_monthly_generation_limit`, `ai_monthly_cost_ceiling_usd_micros`) are typed columns on `institute_settings` (§2.2).

### ER diagram — assessment

```mermaid
erDiagram
  subjects ||--o{ topics : ""
  topics |o--o{ questions : ""
  subjects ||--o{ questions : ""
  questions ||--o{ question_options : "MCQ"
  papers ||--o{ paper_questions : ""
  questions ||--o{ paper_questions : ""
  subjects ||--o{ papers : ""
  grading_schemes ||--o{ grading_scheme_bands : ""
  grading_schemes ||--o{ test_sessions : ""
  academic_sessions ||--o{ test_sessions : ""
  test_sessions ||--o{ tests : "per subject+group"
  papers |o--o{ tests : "optional"
  tests ||--o{ mark_entries : ""
  students ||--o{ mark_entries : ""
  test_sessions ||--o{ report_cards : ""
  students ||--o{ report_cards : ""

  questions {
    uuid id PK
    question_type question_type
    difficulty difficulty
    question_source source "manual|ai"
  }
  tests {
    uuid id PK
    uuid test_session_id FK
    uuid subject_id FK
    date test_date
    smallint total_marks
  }
  mark_entries {
    uuid id PK
    uuid test_session_id FK "denorm sync key"
    uuid student_id FK
    uuid subject_id FK "denorm sync key"
    smallint obtained_marks
    text hlc "per-cell LWW"
  }
  report_cards {
    uuid id PK
    int percent_bp
    text grade
    smallint rank_in_section
    jsonb snapshot "frozen at publish"
  }
```

---

## 10. Notifications & jobs domain — all `[O]` (dispatch is online-only per sync §10; in-app rows reach devices via normal reads, not the sync mirror)

09 §2 is **canonical** for this section; the definitions below physicalize it without re-deciding anything. The pipeline is two-stage (09 §3): `outbox_events` is the transactional outbox — the binding same-transaction insert of 03 §5.6 — fan-out turns events into `notifications` rows (one per event × recipient × channel, carrying the rendered snapshot and retry state), and `notification_deliveries` is the **append-only per-attempt log**.

```
outbox_events                                  TEN AUD           -- transactional outbox (09 §3); server-side, distinct
                                                                 --   from the CLIENT Dexie outbox owned by the sync spec
  event_type         text NOT NULL              -- 'fees.payment.recorded' (ADR-4 event naming)
  entity_type        text NOT NULL
  entity_id          uuid NOT NULL
  payload            jsonb NOT NULL             -- Zod-validated per event_type at emit time
  dedupe_key         text NOT NULL
  status             outbox_status NOT NULL DEFAULT 'pending'  -- pending|processing|processed|dead
  attempts           int NOT NULL DEFAULT 0
  next_attempt_at    timestamptz NOT NULL DEFAULT now()
  last_error         text NULL
  occurred_at        timestamptz NOT NULL
  processed_at       timestamptz NULL
-- IDX: uq_outbox_events_institute_id_dedupe_key UNIQUE (institute_id, dedupe_key)
-- IDX: idx_outbox_events_pending (next_attempt_at) WHERE status = 'pending'   -- cross-tenant drain (09 §2.2 index note)

notifications                                  TEN AUD           -- one row per (event × recipient × channel); rendered
                                                                 --   snapshot + retry state; the in-app inbox row itself
  event_id           uuid NULL REFERENCES outbox_events(id)
  channel            notification_channel NOT NULL
  template_key       text NOT NULL
  locale             text NOT NULL DEFAULT 'en'
  recipient_kind     recipient_kind NOT NULL    -- user|guardian
  recipient_id       uuid NOT NULL
  recipient_user_id  uuid NULL REFERENCES users(id)   -- set when kind='user' (in_app/push target)
  phone_e164         text NULL                  -- SMS: phone SNAPSHOT taken at fan-out (phones change; the send record must not)
  title              text NULL
  body               text NOT NULL              -- rendered at fan-out; immutable evidence
  data               jsonb NULL                 -- deep-link payload {invoiceId: …}
  dedupe_key         text NOT NULL
  status             notification_status NOT NULL DEFAULT 'queued'  -- queued|sending|sent|delivered|failed|skipped|dead
  skipped_reason     text NULL                  -- opt_out|quota|balance|quiet_hours|expired — skips are first-class, never silent
  scheduled_for      timestamptz NULL           -- future = scheduled reminder / quiet-hours re-schedule
  expires_at         timestamptz NULL
  attempts           smallint NOT NULL DEFAULT 0
  last_error_code    text NULL
  sms_segments       int NULL
  cost_paisa         bigint NULL                -- ADR-7 integer paisa
  sent_at / delivered_at / failed_at / read_at  timestamptz NULL
-- IDX: uq_notifications_institute_id_dedupe_key UNIQUE (institute_id, dedupe_key)
-- IDX: idx_notifications_due (scheduled_for) WHERE status = 'queued'          -- cross-tenant drain
-- IDX: idx_notifications_bell (institute_id, recipient_user_id, created_at DESC) WHERE channel = 'in_app'

notification_deliveries                        TEN AUD           -- one row per PHYSICAL attempt; append-only
  notification_id    uuid NOT NULL REFERENCES notifications(id)
  attempt_no         int NOT NULL
  provider           text NOT NULL              -- 'eocean' | 'twilio' | 'webpush' | 'in_app'
  provider_message_id text NULL                 -- SMS gateway id; DLR webhook correlator
  status             delivery_status NOT NULL   -- queued|sent|delivered|failed
  error_code         text NULL
  error_message      text NULL
  segments           int NULL
  cost_paisa         bigint NULL
  requested_at       timestamptz NOT NULL
  completed_at       timestamptz NULL
-- IDX: uq_notification_deliveries_notification_id_attempt_no UNIQUE (notification_id, attempt_no)
-- IDX: idx_notification_deliveries_institute_id_provider_message_id (institute_id, provider_message_id)
--        WHERE provider_message_id IS NOT NULL

notification_templates                         TEN AUD SOFT      -- per-institute OVERRIDES only; system defaults live in
                                                                 --   code (src/features/notifications/templates/defaults.ts, 09 §2.2)
  template_key       text NOT NULL              -- 'fees.reminder.before_due' (ADR-4 event naming)
  channel            notification_channel NOT NULL   -- in_app|sms|push
  locale             text NOT NULL              -- 'en' | 'ur'
  title              text NULL
  body               text NOT NULL              -- '{{student}} کی فیس {{amount}} واجب الادا ہے…'; placeholder whitelist per key
  is_active          boolean NOT NULL DEFAULT true
-- IDX: uq_notification_templates_institute_id_template_key_channel_locale
--        UNIQUE (institute_id, template_key, channel, locale) WHERE deleted_at IS NULL

notification_preferences                       TEN AUD           -- opt-out / mute; absence of a row = default-on
  recipient_kind     recipient_kind NOT NULL
  recipient_id       uuid NOT NULL
  channel            notification_channel NOT NULL
  category           text NOT NULL DEFAULT 'all'   -- 'all' | 'fees' | 'announcements' | 'results' | …
  opted_out          boolean NOT NULL DEFAULT false
  muted_until        timestamptz NULL
-- IDX: uq_notification_preferences UNIQUE (institute_id, recipient_kind, recipient_id, channel, category)

push_subscriptions                             TEN AUD           -- Web Push (VAPID) endpoints
  user_id            uuid NOT NULL REFERENCES users(id)
  device_id          uuid NULL REFERENCES sync_devices(id)
  endpoint           text NOT NULL
  p256dh             text NOT NULL
  auth               text NOT NULL
  user_agent         text NULL
  last_success_at    timestamptz NULL
  expired_at         timestamptz NULL           -- set on 404/410 from the push service; pruned by compaction (09 §4.2)
-- IDX: uq_push_subscriptions_endpoint UNIQUE (endpoint)
-- IDX: idx_push_subscriptions_institute_id_user_id (institute_id, user_id)

institute_sms_settings                         AUD               -- one row per institute (09 §2.2)
  institute_id       uuid PK REFERENCES institutes(id)
  provider           text NOT NULL DEFAULT 'eocean'
  sender_id          text NULL                  -- PTA-registered alphanumeric mask
  default_locale     text NOT NULL DEFAULT 'en'
  monthly_quota_segments int NOT NULL DEFAULT 3000
  daily_cap_segments int NOT NULL DEFAULT 500
  balance_paisa      bigint NOT NULL DEFAULT 0
  rate_paisa_per_segment bigint NOT NULL
  low_balance_threshold_paisa bigint NOT NULL DEFAULT 50000
  quiet_hours_start  smallint NOT NULL DEFAULT 21
  quiet_hours_end    smallint NOT NULL DEFAULT 8
  credentials_encrypted bytea NULL              -- per-institute gateway account (optional; else platform env)

sms_usage_counters                                               -- cheap quota checks without aggregating deliveries
  institute_id       uuid NOT NULL REFERENCES institutes(id)
  month              char(7) NOT NULL           -- 'YYYY-MM' in institute tz (ADR-8)
  segments_sent      int NOT NULL DEFAULT 0
  cost_paisa         bigint NOT NULL DEFAULT 0
-- PK (institute_id, month); updated in the same tx as the delivery row

job_runs                                                         -- PLATFORM table: cron-catalog run ledger + idempotency gate (09 §5)
  id                 uuid PK
  job_key            text NOT NULL              -- 'monthly-dues', 'dispatch-outbox', …
  institute_id       uuid NULL REFERENCES institutes(id)
  period_key         text NOT NULL              -- '2026-08' dues, '2026-07-26' digest (institute-local date)
  status             text NOT NULL              -- CHK IN ('running','succeeded','failed')
  started_at timestamptz NULL, finished_at timestamptz NULL
  stats              jsonb NULL
  error              text NULL
-- IDX: uq_job_runs_job_key_institute_id_period_key UNIQUE (job_key, institute_id, period_key)
```

The `outbox_events` → `notifications` → `notification_deliveries` split is deliberate (09 §3/§6): one committed business change emits one event; fan-out produces N recipient×channel rows, each dedupe-keyed so re-runs insert nothing; retries and backoff live on `notifications` (`attempts`, `status`), while every physical attempt appends an immutable `notification_deliveries` row. Guardian phone numbers and rendered text are **snapshotted** on the notification row at fan-out because the send record must reflect what actually happened, not current data. The two cross-tenant drain indexes are single-column partials, which do not violate the §1.2 tenant-first rule (09 §2.2 index note); RLS on these tables additionally honors `app.role = 'platform_job'` for the drain `SELECT` (09 §2.2). Retention per 09 §2.3: `notifications`/`notification_deliveries` 180 days, processed `outbox_events` 30 days (`dead` rows kept until resolved), `job_runs` 90 days.

---

## 11. Sync infrastructure tables

Shapes are fixed by sync-decision §3.2; this section adds full types, PKs, and indexes only.

```
sync_devices
  id uuid PK, institute_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id),
  device_code text NOT NULL,                    -- 4-char base32
  platform text NULL, client_build text NULL, client_schema_version int NOT NULL DEFAULT 1,
  last_mutation_id bigint NOT NULL DEFAULT 0,   -- FIFO watermark
  last_seen_at timestamptz NULL, revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
-- IDX: uq_sync_devices_institute_id_device_code UNIQUE (institute_id, device_code)
-- IDX: idx_sync_devices_institute_id_last_seen_at (institute_id, last_seen_at)   -- fleet dashboard / MIN_CLIENT_SCHEMA checks

sync_mutations                                  -- forensic ledger + idempotency (sync §3.2, §9)
  device_id uuid NOT NULL REFERENCES sync_devices(id),
  mutation_id bigint NOT NULL,
  institute_id uuid NOT NULL,                   -- denormalized from device for RLS + forensic queries
  type text NOT NULL,                           -- 'fees.recordPayment'
  op_schema int NOT NULL,
  args jsonb NOT NULL, hlc text NOT NULL,
  status text NOT NULL,                         -- CHK IN ('applied','skipped','held','rejected')
  result jsonb NULL,                            -- stored ack (same receipt no on retry)
  applied_at timestamptz NOT NULL DEFAULT now()
-- PK (device_id, mutation_id)                  -- the idempotency key itself
-- IDX: idx_sync_mutations_institute_id_applied_at (institute_id, applied_at DESC)
-- IDX: idx_sync_mutations_status (institute_id, status) WHERE status IN ('held','rejected')

sync_conflicts                                  -- LWW losers, admin review surface (sync §6)
  id uuid PK, institute_id uuid NOT NULL,
  table_name text NOT NULL, entity_id uuid NOT NULL, field text NULL,
  losing_value jsonb NULL, losing_hlc text NOT NULL, winning_hlc text NOT NULL,
  losing_mutation_device_id uuid NULL, losing_mutation_id bigint NULL,
  created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz NULL, resolved_by uuid NULL
-- IDX: idx_sync_conflicts_institute_id_unresolved (institute_id, created_at DESC) WHERE resolved_at IS NULL

sync_dead_letters                               -- SYNC_SUPERSEDED / poison mutations, operator replay (sync §8)
  id uuid PK, institute_id uuid NOT NULL, device_id uuid NOT NULL,
  mutation jsonb NOT NULL,                      -- full original payload, preserved verbatim
  error_code text NOT NULL, parked_entity_ids uuid[] NULL,
  created_at timestamptz NOT NULL DEFAULT now(), replayed_at timestamptz NULL, replayed_by uuid NULL
-- IDX: idx_sync_dead_letters_institute_id_created_at (institute_id, created_at DESC) WHERE replayed_at IS NULL

sync_scope_versions
  user_id uuid PK REFERENCES users(id),
  scope_version int NOT NULL DEFAULT 1          -- bumped by services on role/assignment change

institute_sync_counters
  institute_id uuid PK REFERENCES institutes(id),
  last_version bigint NOT NULL DEFAULT 0,       -- row_version source; row lock serializes writers (sync §3.1)
  epoch int NOT NULL DEFAULT 1                  -- bumped on tombstone compaction ≥ 90 days

client_flags                                    -- kill-switch control block on every push/pull response (05 §6.4)
  id uuid PK,
  institute_id uuid NULL REFERENCES institutes(id),   -- NULL = global row
  kill_switch text NOT NULL DEFAULT 'none',     -- CHK IN ('none','pause-sync','freeze-writes','disable-offline')
  message text NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL, updated_by uuid NULL
-- IDX: uq_client_flags_scope UNIQUE NULLS NOT DISTINCT (institute_id)   -- one row per scope
```

`sync_mutations` are retention-pruned (hard delete) by the weekly compaction job after **90 days** (09 §5.2), except rows with `status IN ('held','rejected')`, which are kept until resolved; resolved `sync_conflicts`/`sync_dead_letters` prune 30 days after resolution, unresolved rows never.

### ER diagram — platform, communications & sync

```mermaid
erDiagram
  institutes ||--|| institute_sync_counters : ""
  institutes ||--o{ number_sequences : "per kind"
  institutes ||--o{ users : ""
  users ||--o{ sessions : "rotating refresh"
  users ||--o{ login_history : ""
  users ||--o{ impersonation_sessions : "super admin"
  users ||--o{ sync_devices : ""
  sync_devices ||--o{ sync_mutations : "FIFO ledger"
  sync_devices ||--o{ sync_dead_letters : ""
  users ||--|| sync_scope_versions : ""
  announcements ||--o{ announcement_targets : "symbolic"
  announcements ||--o{ announcement_reads : "read tracking"
  users ||--o{ announcement_reads : ""
  outbox_events ||--o{ notifications : "fan-out"
  notifications ||--o{ notification_deliveries : "per-attempt log"
  users |o--o{ notifications : "in-app inbox"
  institutes ||--|| institute_sms_settings : ""
  institutes ||--o{ notification_preferences : ""
  users ||--o{ push_subscriptions : ""
  sync_devices |o--o{ push_subscriptions : ""
  institutes ||--o{ audit_logs : "partitioned monthly"
  institutes ||--o{ sync_conflicts : "admin review"
  institutes ||--o{ files : ""

  sync_mutations {
    uuid device_id PK,FK
    bigint mutation_id PK "idempotency key"
    text type "fees.recordPayment"
    int op_schema
    jsonb args
    text status "applied|skipped|held|rejected"
    jsonb result "stored ack"
  }
  number_sequences {
    uuid institute_id PK,FK
    text kind PK "receipt|voucher|admission|..."
    text prefix "RCP-2026-"
    bigint next_value
  }
  audit_logs {
    timestamptz occurred_at PK "partition key"
    uuid id PK
    uuid actor_id
    uuid on_behalf_of "impersonation"
    text action
    jsonb before
    jsonb after
    text source "online|sync"
  }
```

---

## 12. Enum catalog

All Postgres enum types, lowercase snake values (ADR-4). Postgres enums are **expand-only** (`ALTER TYPE … ADD VALUE` is safe online; removal requires a rewrite) — aligned with the expand/contract discipline in §16.

| Enum type | Values |
|---|---|
| `user_role` | `super_admin`, `admin`, `teacher`, `receptionist` |
| `user_status` | `active`, `disabled` |
| `institute_status` | `active`, `suspended`, `archived` |
| `login_event` | `login_success`, `login_failed`, `logout`, `token_refreshed`, `token_revoked`, `refresh_reused`, `lockout`, `unlock`, `password_changed`, `impersonation_start`, `impersonation_end` (04 §1.7) |
| `gender` | `male`, `female`, `other` |
| `guardian_relationship` | `father`, `mother`, `brother`, `sister`, `grandparent`, `uncle`, `aunt`, `other` |
| `student_status` | `active`, `inactive`, `alumni` |
| `enrollment_status` | `active`, `transferred`, `promoted`, `completed`, `withdrawn`, `struck_off` (`transferred` added expand-only for mid-batch section/class transfers — 07 §3.2, 07 Open Q8) |
| `batch_status` | `active`, `closed` |
| `employment_status` | `active`, `on_leave`, `resigned`, `terminated` |
| `attendance_sheet_type` | `student`, `teacher` |
| `attendance_status` | `present`, `absent`, `late`, `leave`, `half_day` |
| `fee_item_type` | `monthly`, `admission`, `registration`, `exam`, `other` |
| `fee_recurrence` | `monthly`, `one_time`, `annual` |
| `invoice_line_type` | `charge`, `discount`, `fine` |
| `fee_invoice_status` | `issued`, `partially_paid`, `paid`, `cancelled` |
| `payment_method` | `cash`, `bank_transfer`, `jazzcash`, `easypaisa`, `cheque`, `card`, `other` |
| `payment_status` | `confirmed`, `held`, `voided` |
| `discount_kind` | `percent`, `fixed` |
| `discount_reason` | `scholarship`, `sibling`, `staff_child`, `financial_aid`, `other` |
| `late_fee_kind` | `fixed`, `per_day`, `percent` |
| `voucher_status` | `recorded`, `approved`, `voided` (08 §2.2 approval workflow) |
| `file_status` | `pending`, `ready` |
| `recurrence_frequency` | `monthly`, `quarterly`, `yearly` |
| `announcement_status` | `draft`, `scheduled`, `published`, `expired`, `cancelled` |
| `announcement_target_type` | `all_students`, `class`, `section`, `batch`, `teachers`, `parents` |
| `question_type` | `mcq`, `short`, `long`, `true_false` |
| `question_source` | `manual`, `ai` |
| `difficulty` | `easy`, `medium`, `hard` |
| `paper_source` | `manual`, `random`, `ai` |
| `paper_status` | `draft`, `finalized`, `archived` |
| `test_session_type` | `monthly`, `mid_term`, `final`, `custom` |
| `test_session_status` | `draft`, `scheduled`, `ongoing`, `completed`, `published` |
| `payslip_status` | `draft`, `approved`, `paid` |
| `document_kind` | `b_form`, `cnic`, `photo`, `certificate`, `transfer_letter`, `contract`, `other` |
| `notification_channel` | `in_app`, `sms`, `push` |
| `recipient_kind` | `user`, `guardian` |
| `notification_status` | `queued`, `sending`, `sent`, `delivered`, `failed`, `skipped`, `dead` (09 §2.1) |
| `outbox_status` | `pending`, `processing`, `processed`, `dead` (09 §2.1) |
| `delivery_status` | `queued`, `sent`, `delivered`, `failed` (09 §2.1) |

Deliberately **not** enums: `sync_mutations.status` and `audit_logs.source` (text + CHECK — the sync spec defines them as text and their evolution cadence is owned there); `number_sequences.kind` (open discriminator, §6.8); `outbox_events.event_type` and `notifications.template_key` (open event/template namespaces per ADR-4); `job_runs.status`, `client_flags.kill_switch`, and the `ai_*` discriminators (text + CHECK — defined that way by 09 §2.2, 05 §6.4, and 10 §6 respectively); `finance_periods.status` and `attendance_entries.approval_status` (text + CHECK — two-/three-value flags specified as text by their requesting docs, 08 §1.2 and 07 §5.2).

---

## 13. Normalization notes

The schema is **3NF as the baseline**, with these structural choices:

- **Extracted 1:N satellites** rather than columns-with-suffixes: `student_phones` (not `phone1/phone2`), `guardians`, `teacher_qualifications`, `question_options`, `announcement_targets`. Each is independently constrained, indexed, and syncable.
- **History as rows, not overwrites**: `enrollments` (promotion inserts), `teacher_salary_revisions`, `fee_structures` (effective-dated rows with `superseded_by`), `payment_voids` (compensating facts). No `_history` shadow tables — the live table *is* the history where the domain demands it; `audit_logs` covers everything else.
- **The enrollment triple is integrity-checked, not just referenced**: composite FKs `(section_id, class_id) → sections(id, class_id)` on `enrollments`, `class_schedules`, and `teacher_assignments` make "Section B of Class 9 attached to Class 11" unrepresentable — a classic silent-corruption vector in school systems.
- **Symbolic targeting**: announcement targets and pull-bucket scopes store criteria (class/batch ids), never materialized member lists; membership is resolved at evaluation time. The one place a resolved list *is* stored — `notifications` (one row per recipient × channel at fan-out) — stores it precisely because it is a historical fact, not a rule.

## 14. Deliberate denormalizations (each with its maintenance rule)

| # | Denormalization | Why | Kept consistent by |
|---|---|---|---|
| 1 | `institute_id` on every child table (`fee_invoice_items`, `attendance_entries`, `question_options`, …) even when derivable from the parent | RLS policies and tenant-first indexes need it locally; joining to the parent inside every policy would wreck plans | Set once at insert from parent; immutable (no UPDATE grant) |
| 2 | `fee_invoices.paid_paisa` + `status` | Fee list/defaulter screens must not aggregate `payment_allocations` per row | Written in the **same transaction** as every allocation/void; nightly reconciliation job asserts `paid_paisa = SUM(allocations)` and alarms on drift |
| 3 | `students.status` (mirrors enrollment state) | Search/filter/export and offline student lists need it without a join over enrollment history | Enrollment service transitions both in one tx |
| 4 | `teachers.monthly_salary_paisa` (mirrors latest `teacher_salary_revisions` row) | Teacher list + payroll job read path | Salary-revision service updates both in one tx |
| 5 | `attendance_sheets.roster_count` | Freezes the denominator: derived "present = roster − exceptions" must not drift when enrollments change later | Snapshotted at first marking; never recomputed |
| 6 | `mark_entries.test_session_id` + `subject_id` (derivable via `test_id`) | They *are* the sync natural key (`uq_mark_entries_test_session_id_student_id_subject_id`, sync §6) and the report-card aggregation key | Set at insert from the test row; immutable |
| 7 | `report_cards.snapshot` jsonb | An issued report card is a document; later mark corrections must not silently rewrite it | Regenerated only by an explicit re-publish (audited) |
| 8 | `notifications.phone_e164` + rendered `body` | The send record must show what was actually sent, to which number | Snapshotted at fan-out (09 §2.2); immutable |
| 9 | `fee_payments.receipt_no` (vs deriving from a sequence-event join) | The receipt number is the row's public identity; printed, searched, audited | Allocated once via `number_sequences` `UPDATE … RETURNING`; unique partial index |
| 10 | `sync_mutations.institute_id` (derivable via device) | RLS on the forensic ledger; per-institute ops queries | Set at insert from the device row |

Rejected denormalizations: stored `overdue` invoice status (derived from `due_date`, §6.4); materialized dashboard aggregate tables (Postgres indexes + `'use cache'`/`cacheTag` handle dashboard ranges at this scale; revisit at the 50k-student tier with materialized views); a `student_credits` balance table (§6.6).

---

## 15. Prisma schema organization

### 15.1 Multi-file schema layout (Prisma ≥ 6, `prismaSchemaFolder` — one file per module, mirroring `src/features/`)

```
prisma/
├── schema/
│   ├── _base.prisma          # datasource (url + directUrl), generator, global enums (user_role, gender, …)
│   ├── platform.prisma       # Institute, AcademyGroup, InstituteSettings, User, Session, LoginHistory,
│   │                         #   ImpersonationSession, File, ClientFlag
│   ├── academic.prisma       # AcademicSession, Batch, Class, Section, Subject, TeacherAssignment, ClassSchedule
│   ├── students.prisma       # Student, Guardian, StudentPhone, Enrollment, StudentSubject,
│   │                         #   StudentNote, StudentDocument
│   ├── teachers.prisma       # Teacher, TeacherQualification, TeacherDocument, TeacherPerformanceNote,
│   │                         #   TeacherSalaryRevision, SalaryPayslip
│   ├── attendance.prisma     # AttendanceSheet, AttendanceEntry
│   ├── fees.prisma           # FeeStructure, FeeStructureItem, StudentFeeAssignment, StudentDiscount,
│   │                         #   LateFeeRule, LateFeeApplication, FeeInvoice, FeeInvoiceItem, FeePayment,
│   │                         #   PaymentAllocation, PaymentVoid, FeeFollowUp, FinancePeriod, NumberSequence
│   ├── expenses.prisma       # ExpenseCategory, ExpenseVoucher, RecurringExpenseTemplate, ExpenseAttachment,
│   │                         #   MonthlyFinanceSummary
│   ├── announcements.prisma  # Announcement, AnnouncementTarget, AnnouncementRead
│   ├── assessment.prisma     # Topic, Question, QuestionOption, Paper, PaperQuestion, GradingScheme,
│   │                         #   GradingSchemeBand, TestSession, Test, MarkEntry, ReportCard
│   ├── ai.prisma             # AiGeneration, AiQuestionDraft, AiUsageMonthly (10 §6)
│   ├── notifications.prisma  # OutboxEvent, Notification, NotificationDelivery, NotificationTemplate,
│   │                         #   NotificationPreference, PushSubscription, InstituteSmsSettings,
│   │                         #   SmsUsageCounter, JobRun (canonical shapes: 09 §2)
│   ├── sync.prisma           # SyncDevice, SyncMutation, SyncConflict, SyncDeadLetter,
│   │                         #   SyncScopeVersion, InstituteSyncCounter
│   ├── audit.prisma          # AuditLog (maps to the partition parent)
│   └── views.prisma          # StudentLedgerEntry (view; previewFeatures = ["views"])
├── migrations/
└── seed/
    ├── index.ts              # dispatcher: SEED_TARGET=system|demo
    ├── system.ts             # platform-global idempotent upserts
    └── demo.ts               # deterministic faker institute
```

Model↔table mapping follows ADR-4 exactly: `model FeePayment { … @@map("fee_payments") }`, `amountPaisa BigInt @map("amount_paisa") @db.BigInt`, `@db.Uuid` on all ids, `@db.Date` on civil dates, `@db.Citext` on `users.email`, `Json @db.JsonB` for all jsonb. Every index/constraint declared in Prisma carries an explicit `map:` name matching §1.2 conventions so migration SQL diffs stay readable.

### 15.2 Client construction (`src/server/db/`)

One Prisma client factory wrapped in two extensions (ADR-2, ADR-6):

- **Tenant extension** — every query on tenant models is rewritten to include `institute_id = ctx.instituteId`; repository methods run inside `prisma.$transaction` blocks that first execute `SET LOCAL app.institute_id = $1` (and `app.role` for the platform DAL). A model without `institute_id` must be explicitly allowlisted (platform + sync tables) or the extension throws at development time.
- **Soft-delete extension** — default `WHERE deleted_at IS NULL` on SOFT-pack models; `withDeleted()` escape hatch for admin/restore surfaces.

BigInt paisa flows as native `bigint` through Prisma; serialization to JSON (sync payloads, action results) goes through `src/lib/money.ts` codecs — no `JSON.stringify` of raw rows at boundaries (already mandated by Zod-at-every-boundary, ADR-9).

### 15.3 What Prisma cannot express (and where it lives instead)

| Artifact | Mechanism |
|---|---|
| Partial unique indexes (`WHERE deleted_at IS NULL`, held-payments queue, teacher-day sheets) | Hand-edited migration SQL |
| `EXCLUDE USING gist` (timetable/teacher overlap, §3.7) | Migration SQL |
| RLS enable + policies, `app_runtime`/`app_migrator` roles, column-level `GRANT UPDATE`, `REVOKE DELETE` | Migration SQL (template helper) |
| `audit_logs` partitioning + pg_partman configuration (04 §5) | Migration SQL |
| `student_ledger_entries` view | Migration SQL + `views.prisma` |
| Expression index `idx_students_institute_id_dob_month`, trgm GIN indexes | Migration SQL |
| CHECK constraints beyond single-column | Migration SQL |

**Binding practice:** schema-affecting work always runs `prisma migrate dev --create-only`, the generated SQL is hand-extended with the artifacts above, then applied. Raw SQL in migrations is a first-class citizen of this codebase, reviewed like code. Prisma remains the source of truth for *models*; migration SQL is the source of truth for *physical* details.

---

## 16. Migration strategy

### 16.1 Environments

| Env | Command | Connection |
|---|---|---|
| Local dev | `prisma migrate dev` (shadow DB automatic on local Postgres) | Direct |
| CI (GitHub Actions) | `prisma migrate diff` drift check + `migrate deploy` against an ephemeral Postgres, then integration tests | Direct |
| Production (Supabase) | `prisma migrate deploy` as a **GitHub Actions job that gates the Vercel promotion** — never from a laptop, never `db push` | `directUrl` (5432, session mode); runtime uses the pooled 6543 URL |

Migrations are **roll-forward only**: a bad migration is corrected by the next migration, never by down-scripts against production; point-in-time recovery (Supabase PITR) is the disaster path, not the workflow.

### 16.2 Expand–contract, tied to the offline fleet (binding)

The Postgres schema serves clients that may be **14 days stale** (offline window) and replay mutations whose `opSchema` is up to two generations old (sync §8). Therefore every schema change is split:

1. **Expand** (deploy N): additive only — new nullable columns / new tables / new enum values / new indexes (`CREATE INDEX CONCURRENTLY` in production SQL). Services dual-write old + new shapes where needed. Sync **up-converters** for affected mutation types ship in the same deploy (`src/server/services/sync/upconvert/…`).
2. **Migrate data** (deploy N, backfill job): idempotent, batched (10k rows), keyed by `id` ranges — run as a `src/server/jobs/` task, not inside the DDL migration (Supabase statement timeouts; lock hygiene).
3. **Contract** (deploy N+k): drop old columns/paths **only after** `MIN_CLIENT_SCHEMA` has been raised — which itself requires ≥ 14 days elapsed *and* fleet confirmation via `sync_devices.client_schema_version` / `last_seen_at` (sync §8). The contract migration's PR must link the fleet-check evidence.

Corollaries: no column renames in place (add → dual-write → drop); enum values are only ever added; `NOT NULL` is introduced as nullable + backfill + `SET NOT NULL` in a later migration; unique constraints on live tables are built as unique indexes `CONCURRENTLY` first, then attached.

### 16.3 Baseline migration contents

Migration `0000_baseline` contains, in order: extensions (`pg_trgm`, `btree_gist`, `citext`, `pg_partman`); the `app_runtime`/`app_migrator` roles + grants/revokes (§1.3, 04 §4.1); all tables/enums (Prisma-generated); hand-written partial/expression/GIN indexes and EXCLUDE constraints; RLS enablement + policies for every tenant table; `audit_logs` partition parent + pg_partman configuration (04 §5); views.

---

## 17. Seed strategy

Three distinct concerns; the third is deliberately **not** a seed script.

### 17.1 System seed — `prisma/seed/system.ts` (every environment, idempotent upserts, runs in CI/CD after `migrate deploy`)

- The platform `super_admin` user (email/password hash from env; refuses to run if env vars missing — ADR-9 fail-fast).
- **No template rows.** System default notification templates live in code (`src/features/notifications/templates/defaults.ts`, en + ur — 09 §2.2); `notification_templates` holds per-institute overrides only, so there is nothing template-shaped to seed.
- Nothing tenant-scoped. Re-runnable forever (keyed upserts on natural keys).

### 17.2 Per-institute bootstrap — a runtime service, not a seed

`src/server/services/platform/provision-institute.ts`, executed in **one transaction** when the super admin creates an institute (and by the demo seed below):

1. `institutes` row + `institute_settings` (defaults: `Asia/Karachi`, PKR, billing day 1, due-day 10) + `institute_sms_settings` (provider `eocean`, default quotas — 09 §2.2).
2. `institute_sync_counters` row (`last_version = 0, epoch = 1`).
3. `number_sequences` rows: `receipt`, `invoice`, `admission`, `voucher`, `employee`, `test` with default prefixes (`RCP-`, `INV-`, `ADM-`, `VCH-`, `EMP-`, `TST-`).
4. The 10 system `expense_categories` (Teacher Salary, Rent, Electricity, Gas, Internet, Water, Cleaning, Office Supplies, Maintenance, Misc; `is_system = true`).
5. Default `grading_schemes` + bands (A+ ≥ 90% … F < 33%, `is_default = true`) and a default `late_fee_rules` row (inactive until configured).
6. The institute `admin` user (invited state) + `audit_logs` entry.

Rationale: institute creation happens in production at runtime — encoding it in a seed script would guarantee drift between "seeded" and "created" institutes. The seed scripts *call* this service; production calls the same service. One code path.

### 17.3 Demo seed — `prisma/seed/demo.ts` (local dev, preview deployments, e2e CI)

`@faker-js/faker` with a **fixed seed (42)** for deterministic snapshots: one demo institute via `provisionInstitute()`, two academic sessions with batches, classes 6th–12th with A/B sections, 8 subjects, 12 teachers with assignments and salary history, ~400 students with guardians/phones/enrollments, 6 months of invoices/payments (including partials, advances, one held duplicate, one voided receipt), 60 days of attendance sheets with realistic exception rates, one completed test session with marks and published report cards, and a spread of notification deliveries in all statuses. This exercises every screen, every dashboard widget, and the sync pull buckets against realistic volumes.

Seed entry point wired via `package.json` → `"prisma": { "seed": "tsx prisma/seed/index.ts" }` with `SEED_TARGET=system|demo`.

---

## Open questions

1. **Sync M-whitelist amendment (needs sync-spec owner sign-off).** Offline admission requires writing `student_phones` and `student_subjects` on-device, but sync-decision §4's M-category enumeration lists neither. This document treats them as M (they carry `FHLC`) and requests the sync spec's whitelist table be amended to enumerate them explicitly. `student_notes` was deliberately left online-only — confirm that's acceptable for the offline admission flow.
2. **Fractional marks.** `mark_entries.obtained_marks` is a whole `smallint` (no-Decimal rule). If the owner needs half-marks, the agreed evolution is an integer centi-marks column (×100), mirroring paisa — confirm whole marks are acceptable for v1.
3. **Guardian dedup across siblings.** Guardians are 1:N under a student; siblings duplicate the guardian row (accepted: no guardian login exists). If a parent portal ever ships, this becomes a `guardians` ↔ `students` M:N refactor — flagging now so it's a conscious future cost.
4. **Multiple branches.** The scalability requirement mentions "multiple academy branches." Current design: one `institutes` row per branch, grouped by `academy_groups` (§2.1, per 11 §8.6 — clean tenancy, per-branch sequences, cross-branch reporting as read-side composition over the owner's memberships). If the owner needs shared student records across branches, that is a schema-level change (a `branches` table under `institutes`) better decided before Phase 1 ends.
5. **Retention windows — settled against the owning docs**, one number per table: `audit_logs` 36 months of partitions, archived before drop (04 §5); `login_history` 400 days (04 §1.7); `sync_mutations` 90 days and resolved `sync_conflicts`/`sync_dead_letters` 30 days after resolution, held/rejected/unresolved rows exempt (09 §5.2 compaction); `notifications`/`notification_deliveries` 180 days, processed `outbox_events` 30 days, `job_runs` 90 days (09 §2.3). Remaining ask: owner sign-off on the whole schedule before the compaction job ships.
6. **Ad-hoc invoices offline.** `fee_invoices` is strictly server-generated (R). A receptionist cannot mint a new invoice offline — they *can* record payments against pulled invoices or as unallocated advances. Confirm this matches front-desk reality; if offline ad-hoc charges are needed, invoices would need to move to category F with provisional numbering, which is a sync-spec change.
7. **Urdu question bodies.** `questions` is single-language (paper PDFs can embed Urdu text in `body`); `notification_templates` carries a `locale`. If per-question language tagging or dual-language papers are required, add `locale` to `questions` in an expand migration.
