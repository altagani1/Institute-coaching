# 07 — Module Design: Academic & Operations

**Status:** Accepted · **Date:** 2026-07-26 · **Covers modules:** `classes`, `subjects`, `students`, `teachers`, `attendance`, `dashboard`, `portal` (ADR-10 keys) · **Upstream (binding):** `00-foundations.md`, `02-database.md`, `context/sync-decision.md`, `context/nextjs16-brief.md`

Modules are presented in **build-dependency order** (ADR-10), not requirements order: `classes` → `subjects` → `students` → `teachers` → `attendance` → `dashboard` → `portal`. Entity names below conform to the sync spec §4 category table, ADR-4 naming, and **the physical schema in `02-database.md`, which is authoritative for table/column/enum shapes** — this document uses its exact names throughout; where a module needs something 02 lacks, it is filed as an explicit amendment request (Open Q8), never a silent divergence. Tables outside the sync spec §4 enumeration (`student_subjects`, `student_phones`, `class_schedules`, `teacher_qualifications`, `teacher_salary_revisions`, `teacher_documents`, `teacher_performance_notes`, `student_notes`) are flagged in Open Questions for ratification into the sync whitelist/pull buckets.

---

## 0. Conventions shared by every module in this document

**Read-path rule (from sync spec §2).** Every **offline-capable screen** is a client component reading **Dexie via `useLiveQuery`** — the server is never on its read path. Every **online-only screen** is an RSC reading the DAL, cached with `'use cache'` + `cacheLife` + `cacheTag` where the data is per-institute (never per-user inside a cached scope; `instituteId` and civil-date arguments are passed in, `cookies()`/session stay outside the cache boundary).

**Write-path rule.** Offline-capable mutations are **outbox mutations** (enqueued to Dexie `outbox`, pushed by the sync loop, applied by rebase handlers in `src/server/services/sync/handlers/`) — the UI never calls a Server Action for these, even when online, so there is exactly one write path per intent. Online-only mutations are **Server Actions** in `features/<module>/actions.ts`, each doing its own authz (`requirePermission`, surfaced via `forbidden()`), each calling `updateTag(tag)` for read-your-own-writes. Sync rebase handlers invalidate the same tags with `revalidateTag(tag, 'max')` scheduled via `after()` in the push Route Handler.

**Cache-tag registry.** One canonical helper, `src/lib/cache-tags.ts`:

```ts
type CacheTag = `${ModuleKey}:${InstituteId}` | `${ModuleKey}:${InstituteId}:${string}`;
export function cacheTagFor(module: ModuleKey, instituteId: string, qualifier?: string): CacheTag;
// examples: 'students:018f…', 'fees:018f…:collections:2026-07', 'attendance:018f…:2026-07-26'
```

**Creation of M-category rows offline.** The sync spec defines the generic `master.update` mutation for category-M tables. This document uses its creation counterpart **`master.create`** (full row image, client UUIDv7, same whitelisted table+field map). Table-specific hooks inside the generic rebase handler allocate business numbers (`roll_no` for `enrollments` rows created outside admission — transfers, re-admissions) from `number_sequences` per ADR-3. **Admission is not a `master.create` batch:** it travels as the single aggregate mutation **`students.admit`** (nested student + guardians + `student_phones` + enrollment + `student_subjects` args — 06 §5.4), whose rebase handler allocates `admission_no` and `roll_no` and issues the admission invoice atomically (08 §1.5). Provisional local references follow the sync spec's device pattern: `PRV-{deviceCode}-{n}` from per-kind local counters in `sync_state`. Both points are listed in Open Questions for the sync spec owner to ratify.

**Action-result contract.** All Server Actions return ADR-9 unions:

```ts
type ActionResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope };
```

---

## 1. `classes` — Class Management (sessions, classes, sections, batches, capacity, timetable)

### 1.1 Purpose & scope

Owns the academic structure every other module hangs off: grade levels (`classes`), sections within a grade (`sections`), academic sessions (`academic_sessions`) and their cohorts (`batches`), per-section capacity, and the weekly timetable (`class_schedules`). **Decision (02 §3.1/§3.2): `academic_sessions` is the calendar container (dates, `is_current` flag, invoicing/reporting boundary); `batches` is the cohort label students enroll into, FK'd to a session.** Most institutes get exactly one batch per session (bootstrap creates it automatically, named after the session); morning/evening cohorts get a second batch without a schema change. Rejected: collapsing the two into one table (a merged table would force multi-cohort institutes into fake duplicate sessions with conflicting date ranges, and the sync spec names `batches` as a first-class enrollment coordinate); sections as free-floating labels shared across grades (capacity and rosters are per grade-section, so `sections` carry `class_id`).

### 1.2 Key screens & flows

| Screen | Route | Path type |
|---|---|---|
| Structure manager (classes → sections tree, capacity, batch panel) | `src/app/(institute)/classes/page.tsx` | Offline-capable (Dexie) reads; **structure edits online + offline, structure deletes online-only** (§1.5) |
| Batch rollover wizard | `(institute)/classes/rollover/page.tsx` | Online-only (see `students` §3.7 for the promotion half) |
| Timetable builder | `(institute)/classes/timetable/[sectionId]/page.tsx` | Edit online-only; view offline (pull-only mirror) |

**Session & batch lifecycle.** `academic_sessions` carry the dates and the single `is_current` flag (`uq_academic_sessions_current`); `batches.status: 'active' | 'closed'` (02 §3.2). Creating the "2027-28" session + batch while "2026-27" is still `active` is normal (overlapping sessions during exams/admissions); only `is_current` is single-valued. Closing a batch requires zero `active` enrollments in it (`CLS_BATCH_HAS_ACTIVE_ENROLLMENTS`); closing flips remaining terminal-state bookkeeping and freezes the batch's timetable.

**Timetable builder flow.** Grid per (class, section, batch): days × time slots. Admin drags a (subject, teacher) chip into a cell; the service validates inside the write transaction: (a) section not double-booked, (b) **teacher not booked in any other section at an overlapping time** — a `SELECT … FOR UPDATE` over the teacher's `class_schedules` for that `day_of_week`, rejecting overlap with `CLS_TEACHER_SLOT_CLASH { conflictingSlotId }`, (c) teacher actually assigned that subject+group in `teacher_assignments` (warning, overridable — substitute periods are real). "Copy week from previous batch" clones a section's schedule into the new batch in one transaction. The service checks exist to return friendly, structured errors; the hard backstop is 02 §3.7's `EXCLUDE USING gist` constraints (`excl_class_schedules_room_overlap`, `excl_class_schedules_teacher_overlap`, via `btree_gist`), which make section overlap and teacher double-booking database-impossible even if a code path slips past the service.

### 1.3 Data touched

| Entity (exact table) | Sync cat. | Key columns / constraints (details in 02-database) |
|---|---|---|
| `classes` | M | `id, institute_id, name, level_order smallint`; `uq_classes_institute_id_name … WHERE deleted_at IS NULL` |
| `sections` | M | `id, institute_id, class_id, name, capacity smallint DEFAULT 40 (CHK > 0)`; `uq_sections_class_id_name … WHERE deleted_at IS NULL` |
| `academic_sessions` | R | `id, institute_id, name, start_date date, end_date date, is_current bool`; `uq_academic_sessions_institute_id_name … WHERE deleted_at IS NULL`; `uq_academic_sessions_current (institute_id) WHERE is_current AND deleted_at IS NULL`; `chk_academic_sessions_range (start_date < end_date)` |
| `batches` | M | `id, institute_id, academic_session_id, name, status batch_status ('active','closed')`; `uq_batches_institute_id_name … WHERE deleted_at IS NULL` |
| `class_schedules` | R (pull-only) | `id, institute_id, class_id, section_id, batch_id, subject_id, teacher_id NULL, day_of_week smallint (ISO 1..7, CHK), start_time time, end_time time, room text NULL`; `excl_class_schedules_room_overlap` + `excl_class_schedules_teacher_overlap` (EXCLUDE USING gist, 02 §3.7); `chk (start_time < end_time)` |
| `number_sequences` | — | not used by this module |
| `audit_logs` | O | every mutation, via services |

Events: `classes.class.created`, `classes.section.updated`, `classes.batch.closed`, `classes.schedule.placed`, `classes.schedule.removed`.

### 1.4 Permissions (ADR-5 row 4)

| Action | admin | teacher | receptionist |
|---|---|---|---|
| `classes:create` / `classes:update` (incl. timetable edit, capacity) | ✔ | — | — |
| `classes:read` | ✔ | ✔ (all structure; needed to render registers) | ✔ |
| `classes:delete` (soft-delete class/section/batch/slot) | ✔ | — | — |

### 1.5 Offline behavior

- **Works offline:** reading the full structure and timetable (all-roles pull bucket per sync §5). Admin edits to `classes`/`sections`/`batches` rows travel as `master.update` (field-level LWW) — rare but allowed. `academic_sessions` are category R — created/edited online only.
- **Online-only by module decision:** structure **deletes** and **timetable edits**. Deleting a section while another device enrolls into it offline would force the enrollment into a deterministic-reject dead letter; gating deletes (and slot placement, which needs the clash check against current state) behind connectivity removes that whole conflict class for operations that are inherently deliberate desk work. The UI disables these controls when `navigator.onLine` is false and the enqueue guard refuses them regardless.
- **Conflicts:** concurrent field edits on the same section (e.g., two admins renaming) → per-field HLC LWW, loser archived to `sync_conflicts`.

### 1.6 Reports & exports owned

Every export in this document follows the single-inventory convention **`GET /api/v1/exports/{reportKey}?{queryParams}`** — the inventory is owned by 03 §10.2 (catalog style of 08 §7.2), and each report key below is registered there.

| Export | Endpoint (Route Handler, online-only) | Formats |
|---|---|---|
| Section timetable | `GET /api/v1/exports/timetable-section?sectionId&batchId` | PDF |
| Teacher weekly timetable | `GET /api/v1/exports/timetable-teacher?teacherId&batchId` | PDF |
| Capacity utilization (enrolled vs capacity per section) | `GET /api/v1/exports/capacity-utilization?batchId` | CSV, Excel |

### 1.7 Edge cases & business rules

- **Capacity is advisory-at-sync, hard-online-without-override.** Online enrollment into a full section fails with `CLS_CAPACITY_EXCEEDED` unless the actor holds `students:approve` and sets an explicit `overrideCapacity: true` (audited). An **offline** admission can only check the possibly-stale mirror (advisory warning); at replay the rebase handler **applies anyway** and raises an over-capacity admin task — dead-lettering a real child's admission over a soft cap is worse than a section running at 41/40.
- **Batch-year rollover** is a two-module choreography: `classes` creates the new session + batch and clones timetables; `students` owns promotion (§3.7). Order is enforced by the wizard (the target batch must exist and be `active` before promotion targets it).
- **`day_of_week` is ISO 1–7 anchored Monday=1 (02 §3.7)**, rendered per institute; times are naive `time` — the timetable is civil-clock local to the institute (ADR-8), never UTC-converted.

---

## 2. `subjects` — Subject Management

### 2.1 Purpose & scope

Subject catalog (name, unique code), and — via `teacher_assignments`, whose lifecycle it co-owns with `teachers` — the "assigned teacher" view. **Decision: subjects are institute-global, not per-class.** "Physics" exists once; its binding to grade 11-A-2026-27 with teacher X is a `teacher_assignments` row, and a student's elective set is `student_subjects`. Rejected: per-class subject rows (duplicates "Physics" nine times and breaks cross-grade question-bank reuse, which module 11 needs).

### 2.2 Key screens & flows

- **Subject list + detail** — `(institute)/subjects/page.tsx`, offline-capable list; detail shows code, assigned teachers per (class, section, batch) from `teacher_assignments`, and the subject's weekly slots read from `class_schedules` (owned by `classes`; this module only renders them).
- **Assign-teacher flow** — from subject detail or teacher detail; creates/ends `teacher_assignments` rows. Online + offline (M category).

### 2.3 Data touched

| Entity | Sync cat. | Notes |
|---|---|---|
| `subjects` | M | `id, institute_id, name, code`; `uq_subjects_institute_id_code … WHERE deleted_at IS NULL` |
| `teacher_assignments` | M | `id, institute_id, teacher_id, subject_id, class_id, section_id, batch_id`; `uq_teacher_assignments_scope (teacher_id, subject_id, class_id, section_id, batch_id) WHERE deleted_at IS NULL` (02 §3.6). **This table is the RBAC ownership-scope source (ADR-5) and the teacher pull-bucket predicate (sync §5)** — every write bumps `sync_scope_versions` for the affected teacher's user. |
| `class_schedules` | R | read-only here |

Events: `subjects.subject.created`, `subjects.assignment.created`, `subjects.assignment.ended`. Errors: `SUB_CODE_TAKEN`, `SUB_ASSIGNMENT_EXISTS`, `SUB_IN_USE` (delete guard while enrollments/questions reference it).

### 2.4 Permissions (ADR-5 row 5)

admin `C R U D`; teacher `R`; receptionist `R`. Assignment writes are `subjects:update` (admin-only). Subject **delete** follows the same online-only gate as class-structure deletes (§1.5).

### 2.5 Offline behavior

Reading subjects/assignments: offline for all roles (all-roles bucket + teacher's own assignments). Subject/assignment edits: offline-capable for admin via `master.update`/`master.create`; conflicts are field-level LWW. The dangerous one — **assignment changed while the affected teacher is offline** — is handled by the sync protocol, not this module: the teacher's `scope_version` bump makes their next pull return `resetBuckets`, dropping and re-bootstrapping the group data they no longer (or newly) own. Queued mutations from the revoked scope are re-authorized at replay and dead-letter with `PERM_FORBIDDEN` (sync §7) — visible, not silent.

### 2.6 Reports & exports owned

| Export | Endpoint | Formats |
|---|---|---|
| Subject–teacher allocation matrix (per batch) | `GET /api/v1/exports/subject-allocations?batchId` | PDF, Excel |

### 2.7 Edge cases & business rules

- Subject `code` is uppercase-normalized at the Zod boundary (`PHY-11` and `phy-11` collide by design).
- Ending an assignment (teacher leaves, §4.7) sets `deleted_at` (soft delete) rather than hard delete — historical attendance/marks keep meaning through the audit trail; the partial unique index frees the slot for the replacement.
- A subject with live `student_subjects` or question-bank rows cannot be deleted (`SUB_IN_USE`); it can be renamed (LWW-safe, single field).

---

## 3. `students` — Student Management

### 3.1 Purpose & scope

Admission, student profile (CNIC/B-Form, DOB, gender, address, photo, emergency notes), guardians with multiple phone numbers (phones modeled as `student_phones` rows, 02 §4.3), the **enrollment lifecycle** ((class, section, batch) triple + subject choices + roll number + status history), search/filter/export, and notes. This module owns `enrollments` end-to-end — including promotion, transfer, and deactivation — because every transition is a student-record fact; `classes` only supplies the structure being enrolled into.

### 3.2 Key screens & flows

| Screen | Route | Path type |
|---|---|---|
| Student list (search/filter: batch, class, section, status, dues via fees mirror) | `(institute)/students/page.tsx` | Offline (Dexie, indexed by `institute_id+status`, name prefix) |
| Admission wizard | `(institute)/students/new/page.tsx` | **Fully offline-capable** |
| Student profile (tabs: profile, guardians, enrollment history, attendance, fees ledger, notes, documents) | `(institute)/students/[studentId]/page.tsx` | Offline except notes/documents tabs |
| Enrollment actions (transfer / withdraw / re-admit) | dialogs on profile | Offline-capable |
| Promotion (batch rollover) wizard | `(institute)/students/promote/page.tsx` | **Online-only** |

**Admission wizard (5 steps).**

1. **Identity** — name, father name, DOB, gender, CNIC/B-Form, photo (photo upload deferred to online; the queued admission carries no file — sync §10 keeps uploads online-only). **Duplicate detection runs here**: exact match on `b_form_cnic` against the local mirror (receptionist's bucket contains all students, so the offline check is near-authoritative), plus fuzzy warning on (normalized name, DOB) or (father name + any `student_phones` number) match. Warnings never block — the server re-checks at apply.
2. **Guardians & phones** — 1..n guardians (`relationship`, name, CNIC, occupation, `is_primary`, `is_emergency_contact`), each with phone numbers captured as `student_phones` rows (`phone_e164`, `label`, `is_primary`, `sms_enabled` — 02 §4.3), plus `emergency_notes` on the student.
3. **Enrollment** — batch → class → section (capacity meter from mirror counts), subject picks (`student_subjects`).
4. **Fees kickoff** — selects the fee structure / admission-fee collection; hands off to the `fees` module (doc 08) inside the same wizard shell; the fee mutations reference the client-generated `student_id` UUIDv7 directly.
5. **Review & save** — one Dexie transaction writes the optimistic rows (`_pending: true`) **and** one aggregate outbox mutation **`students.admit`** (nested student + guardians + `student_phones` + enrollment + `student_subjects` args — 06 §5.4), applied atomically by its rebase handler (08 §1.5) so a rejection never leaves a partial admission; the optional linked `fees.recordPayment` from step 4 shares `entityIds` so it parks if the admission dead-letters (sync §5). The confirmation screen shows the provisional admission reference `PRV-{deviceCode}-{n}` (a device-local display alias — `admission_no` stays NULL until apply, 02 §4.1); the push ack's `effects` swaps in the official `admission_no` and `roll_no`.

**Enrollment lifecycle state machine.** An enrollment row is append-mostly: field edits (section change is NOT a field edit — see transfer) plus exactly one status transition out of `active`. History = the student's ordered row set (`enrolled_on`/`ended_on`, 02 §4.4) — no chain pointer needed.

```mermaid
stateDiagram-v2
    [*] --> active : admit (new enrollment row,\nroll_no allocated)
    active --> transferred : transfer — row terminates,\nNEW active row in target\n(class, section, batch)
    active --> promoted : batch rollover — row terminates,\nNEW active row in next class + batch
    active --> withdrawn : deactivate (reason, date);\nstudent.status → inactive\nif no other active row
    active --> completed : final-class batch closed
    transferred --> [*]
    promoted --> [*]
    withdrawn --> [*]
    completed --> [*]
    note right of withdrawn
        Re-admission = a brand-new
        active enrollment row; terminal
        rows are immutable history.
    end note
```

Invariant (DB-enforced): `uq_enrollments_student_active (student_id) WHERE status = 'active' AND deleted_at IS NULL` (02 §4.4). `transferred` is ratified into 02's `enrollment_status` enum as an expand-only amendment in this change set (Open Q8 — resolved; this section is the spec).

**Transfer** (section/class change mid-batch): terminal-update the old row (`status='transferred'`, `ended_on`, `end_reason`) + `master.create` a new active row; roll number reallocated in the target section. **Deactivation**: sets `status='withdrawn'` with reason enum (`left`, `expelled`, `long_absence`, `fees_default`, `other`) written to `end_reason` + `ended_on`; flips `students.status='inactive'`; fee invoicing for the student stops from the next cycle (contract with doc 08). **Promotion** is bulk-only (§3.7).

### 3.3 Data touched

| Entity | Sync cat. | Key columns / constraints |
|---|---|---|
| `students` | M | `id, institute_id, admission_no text NULL (NULL while offline-provisional), full_name, father_name, gender, date_of_birth date NULL, b_form_cnic text NULL, address, city, photo_file_id uuid NULL, admission_date date, status student_status ('active','inactive','alumni'), emergency_notes text NULL`; `uq_students_institute_id_admission_no … WHERE admission_no IS NOT NULL AND deleted_at IS NULL`; expression index `idx_students_institute_id_dob_month` for the birthday widget (02 §4.1) |
| `guardians` | M | `id, institute_id, student_id, full_name, relationship, cnic NULL, occupation NULL, is_primary bool, is_emergency_contact bool`; `uq_guardians_student_primary (student_id) WHERE is_primary AND deleted_at IS NULL` |
| `student_phones` | M (whitelist — Open Q2) | `id, institute_id, student_id, guardian_id NULL, phone_e164, label NULL, is_primary bool, sms_enabled bool` (02 §4.3) |
| `enrollments` | M | `id, institute_id, student_id, class_id, section_id, batch_id, roll_no text NULL, status enrollment_status, enrolled_on date, ended_on date NULL, end_reason text NULL`; one-active partial unique (above); `uq_enrollments_roll (institute_id, class_id, section_id, batch_id, roll_no) WHERE roll_no IS NOT NULL AND deleted_at IS NULL` |
| `student_subjects` | M (whitelist — Open Q2) | `id, institute_id, enrollment_id, subject_id`; `uq_student_subjects_enrollment_id_subject_id … WHERE deleted_at IS NULL` |
| `student_notes` | O (online-only) | running staff notes; admission-time remarks ride in the `students.admit` args and are written as a `student_notes` row by the handler at apply, so the wizard stays offline-complete without a `remarks` column |
| `number_sequences` | — | kinds: `admission`; `roll:<classId>:<sectionId>:<batchId>` (per-section roll counters, 02 §6.8) |

Events: `students.student.admitted`, `students.student.updated`, `students.enrollment.transferred`, `students.enrollment.withdrawn`, `students.batch.promoted`. Errors: `STU_DUPLICATE_CNIC`, `STU_ALREADY_ACTIVE_ENROLLMENT`, `STU_NOT_ACTIVE`, `STU_PROMOTION_PARTIAL_CONFLICT`.

### 3.4 Permissions (ADR-5 row 2)

| Action | admin | teacher | receptionist |
|---|---|---|---|
| `students:create` (admit) | ✔ | — | ✔ |
| `students:read` | ✔ all | ✔ own groups only (DAL-scoped via `teacher_assignments`) | ✔ all |
| `students:update` (profile, guardians, transfer, deactivate) | ✔ | — | ✔ |
| `students:delete` (soft-delete a mistaken record) | ✔ | — | — |
| `students:approve` — **defined here:** commit bulk promotion; capacity override; duplicate-merge resolution | ✔ | — | — |

### 3.5 Offline behavior

- **Works offline:** admission end-to-end (with provisional numbers), profile & guardian edits, transfer, deactivation, search/list (receptionist + admin buckets carry all students; teachers carry only assigned groups).
- **Conflicts & resolution:**
  - Two devices edit the same student → per-field HLC LWW; disjoint edits (phone vs address) both survive; overlapping-field losers archived to `sync_conflicts` for the admin review screen.
  - Same child admitted on two devices offline → if both carry the same `b_form_cnic`, the second `students.admit` fails the rebase handler's duplicate re-check against current state (`STU_DUPLICATE_CNIC`) → deterministic reject → dead letter carrying the whole aggregate (guardians/phones/enrollment fall with it; a linked fee payment parks via shared `entityIds`) + admin task ("merge or discard"); merge is an online admin action (`students:approve`) that re-points the duplicate's fee payments (held per sync §6) to the surviving student. If CNIC is absent on either record, both apply and the nightly duplicate-suspects job (name+DOB heuristic) raises a review task — fuzzy matching is advisory, never destructive.
  - Two devices transfer the same student → the second new-row `master.create` violates the one-active partial unique → dead letter + admin review; the terminal-update of the old row merges by field LWW harmlessly.
- **Sensitive fields at rest:** `b_form_cnic` and `student_phones.phone_e164` are AES-GCM-encrypted in Dexie per sync §7.

### 3.6 Reports & exports owned

| Export | Endpoint | Formats |
|---|---|---|
| Student list (current filters) | `GET /api/v1/exports/students-roster?batchId&classId&sectionId&status` | CSV, Excel |
| Student profile sheet | `GET /api/v1/exports/student-profile?studentId` | PDF |
| Admission register (date range) | `GET /api/v1/exports/admissions-register?from&to` | PDF, Excel |
| Enrollment history per student | part of profile PDF | PDF |

(The cross-module `reports` module composes these; canonical single-entity exports live here.)

### 3.7 Edge cases & business rules

- **Bulk promotion (batch-year rollover)** — online-only Server Action `promoteBatch` gated by `students:approve`. Wizard: pick source (class, section, batch) → target (next class, section, new batch) → per-student disposition grid defaulting to *promote*, with *retain* (repeat class in new batch) and *hold* (skip; e.g., pending dues — the grid shows outstanding balance from `fee_invoices`) → preview → commit in one transaction (≤ a few hundred rows). Each promoted student: old row → `promoted`, new active row with fresh roll number. Online-only because it is a mass mutation with cross-student invariants (capacity of target, dues policy) that would be miserable to rebase mutation-by-mutation; individual transfers remain offline-capable for the odd case.
- **Roll numbers**: allocated per (batch, class, section) sequence at enrollment apply, ordered by server apply time. Admin may **re-sequence alphabetically** once, before the batch's first attendance sheet exists (`students:approve`, bulk update, audited); after attendance exists, re-sequencing is blocked to keep printed registers stable.
- **Admission number** is institute-lifetime (kind `admission`), never per-batch — a student keeps it across promotions and re-admissions (re-admission reuses the existing `students` row).
- **Birthday data source**: `students.date_of_birth` (plain `DATE`, ADR-8). Feb-29 birthdays surface on Feb-28 in non-leap years. Consumed by the dashboard (§6).

---

## 4. `teachers` — Teacher Management

### 4.1 Purpose & scope

Teacher profiles (qualifications via `teacher_qualifications`, experience, joining date, CNIC, contact), salary and salary history, subject/group assignments (shared ownership of `teacher_assignments` with `subjects`), documents, performance notes, and the link to a login (`teachers.user_id`). Salary **payment** (slips, disbursement) belongs to `expenses` (doc 08); this module owns the salary **terms** (`monthly_salary_paisa` + `teacher_salary_revisions`). Teacher attendance mechanics live in `attendance` (§5); this module surfaces them on the teacher profile.

### 4.2 Key screens & flows

- **Teacher list** — `(institute)/teachers/page.tsx`; offline for admin (full bucket); receptionist reads basic directory (their pull bucket excludes salary columns — enforced server-side by bucket projection, not client filtering).
- **Teacher profile** — `(institute)/teachers/[teacherId]/page.tsx`; tabs: profile, assignments (per batch), attendance summary, salary history (admin, online-only), documents (online-only), notes (online-only).
- **Onboard flow** — create profile → optionally provision login (Auth.js invite, online-only) → assign subjects/groups (§2.2).
- **Offboard flow (teacher leaving mid-session)** — guided wizard, online-only: pick leaving date → shows every live dependency: active `teacher_assignments`, future `class_schedules`, upcoming `test_sessions` → reassign each to a replacement (or leave unassigned = flagged gaps) → end assignments (soft delete, §2.7) → set `teachers.employment_status='resigned'` (or `'terminated'`); the wizard's leaving date drives the assignment end dates and the final payslip period → hand off final-salary settlement to `expenses`. Historical `attendance_entries` and marks keep the original `teacher_id` — facts don't get rewritten. The departing teacher's `sync_devices` rows are revoked (`revoked_at`), and their user is disabled after the wizard confirms zero unsynced mutations (admin can adopt a stranded outbox per sync §7).

### 4.3 Data touched

| Entity | Sync cat. | Key columns |
|---|---|---|
| `teachers` | M | `id, institute_id, user_id uuid NULL UNIQUE, employee_no text NULL, full_name, gender, cnic NULL, phone_e164 NULL, address NULL, photo_file_id uuid NULL, joining_date date, experience_years smallint NULL, monthly_salary_paisa bigint, employment_status ('active','on_leave','resigned','terminated')`; `uq_teachers_institute_id_employee_no … WHERE employee_no IS NOT NULL AND deleted_at IS NULL`. **`monthly_salary_paisa` is excluded from the `master.update` field whitelist and from non-admin pull buckets** — salary edits are online-only Server Actions. |
| `teacher_assignments` | M | see §2.3 |
| `teacher_qualifications` | O | `id, institute_id, teacher_id, degree, institution NULL, year_completed NULL, grade NULL` (02 §4.8) |
| `teacher_salary_revisions` | O | `id, institute_id, teacher_id, effective_from date, monthly_salary_paisa bigint, reason, approved_by`; append-only history, written by the same Server Action that updates `teachers.monthly_salary_paisa` |
| `teacher_documents` | O | metadata + `file_id`; uploads online-only (sync §10) |
| `teacher_performance_notes` | O | performance notes + optional 1–5 rating, admin-only |

Events: `teachers.teacher.created`, `teachers.teacher.deactivated`, `teachers.salary.revised`. Errors: `TCH_HAS_ACTIVE_ASSIGNMENTS` (deactivate without offboard wizard), `TCH_USER_ALREADY_LINKED`, `TCH_UNSYNCED_DEVICE` (offboard with pending outbox).

### 4.4 Permissions (ADR-5 row 3)

admin `C R U D`; teacher `R (self)` — own profile, own assignments, own salary history/slips; receptionist `R` — directory fields only, never salary. No approve column. `teachers:delete` soft-deletes a profile created in error; a teacher with any historical attendance/marks/salary rows can only be deactivated, never deleted (`TCH_HAS_ACTIVE_ASSIGNMENTS` generalizes to `TCH_HAS_HISTORY`).

### 4.5 Offline behavior

Profile reads offline (admin: all; teacher: self; receptionist: directory projection). Profile field edits offline via `master.update` (field-level LWW; salary field excluded). Onboard/offboard, login provisioning, salary revision, documents, notes: online-only. Conflict surface is small — teacher rows are edited by one admin in practice; any LWW loser lands in `sync_conflicts`.

### 4.6 Reports & exports owned

| Export | Endpoint | Formats |
|---|---|---|
| Teacher directory | `GET /api/v1/exports/teachers-directory` | CSV, Excel |
| Teacher workload (assignments × periods/week from `class_schedules`) | `GET /api/v1/exports/teacher-workload?batchId` | PDF, Excel |
| Salary history per teacher (admin) | `GET /api/v1/exports/teacher-salary-history?teacherId` | PDF |

### 4.7 Edge cases & business rules

- **Teacher leaving mid-session** is the wizard in §4.2 — the binding rule is *no dangling forward references*: after offboard, no `class_schedules.teacher_id`, upcoming `test_sessions`, or active `teacher_assignments` may point at a non-`active` teacher (service invariant checked in the same transaction; gaps are explicit `teacher_id NULL` slots that the dashboard flags).
- A teacher may also be a parent/guardian; `guardians` rows are independent of `teachers` — no linking, no special-casing.
- `experience_years` is captured at onboarding and not auto-incremented; the profile displays computed tenure from `joining_date` separately.

---

## 5. `attendance` — Student & Teacher Attendance

### 5.1 Purpose & scope

Exception-based daily attendance for students (per class-section-batch) and teachers (per institute), statuses `present | absent | late | leave | half_day`, calendar views, monthly summaries, and the leave-approval flow. The **hard rule** (requirements + ADR-8 + sync §6): exactly **one attendance record set per class-section per day**, expressed as a unique constraint on a `DATE` column and an upsert-on-natural-key sync mutation.

### 5.2 Key screens & flows

| Screen | Route | Path type |
|---|---|---|
| Daily register (per section) | `(institute)/attendance/page.tsx` (section/date pickers) | Fully offline |
| Teacher attendance register | `(institute)/attendance/teachers/page.tsx` | Fully offline (admin) |
| Calendar view (month, per section or per student) | `(institute)/attendance/calendar/page.tsx` | Offline |
| Monthly summary | `(institute)/attendance/summary/page.tsx` | Offline (mirror aggregate) |
| Leave approvals queue | `(institute)/attendance/approvals/page.tsx` | Online-only (`attendance:approve`) |

**Exception-based marking flow (honors the one-sheet rule end-to-end):**

```mermaid
flowchart TD
    A[Open register: section + date] --> B{Sheet exists in mirror\nfor class+section+batch+date?}
    B -- no --> C[Render roster from active enrollments\non that date - all rows default PRESENT]
    B -- yes --> D[Render sheet: exceptions overlaid\non default-present roster]
    C --> E[Marker taps exceptions only:\nabsent / late / leave / half-day + note]
    D --> E
    E --> F[Save: one Dexie tx →\noptimistic sheet+entries with _pending\n+ outbox attendance.markSheet\nsheetId=UUIDv7, only EXCEPTION entries]
    F --> G[Sync push → rebase handler:\nUPSERT sheet on natural key\nuq institute+class+section+batch+date]
    G --> H{Sheet already existed\nfrom another device?}
    H -- no --> I[Insert sheet + entries]
    H -- yes --> J[Adopt canonical sheet_id via effects;\nUNION of exception sets;\nper-student HLC LWW on overlap;\nlosers → sync_conflicts]
    I --> K[Pull returns canonical rows;\n_pending dropped; register converges]
    J --> K
```

Corrections re-open the same register; **reverting a marked absentee to present writes an explicit `status='present'` override entry** (never a delete) so the correction replicates and wins LWW (sync §6). Nothing in the UI ever creates a second sheet for the same (class, section, batch, date) — the mutation is an upsert by construction.

**Teacher attendance** uses the identical mechanism with one institute-wide sheet per day (`sheet_type='teacher'`); the natural merge key per teacher is effectively `(institute_id, teacher_id, date)` as the sync spec specifies. Marked by admin (or receptionist? no — matrix says students only; admin marks teachers). **Teacher self-leave**: a teacher submits a leave request from the portal, which writes an `attendance_entries` row (`status='leave'`, `approval_status='pending'`) on the relevant day's teacher sheet; admin approves/rejects (`attendance:approve`), flipping `approval_status`. (`approval_status` is ratified into 02 §5.2 as an expand-only amendment in this change set — Open Q8, resolved.) Student `leave` entries need no approval (a marker recording "leave" is a fact, not a request).

### 5.3 Data touched

| Entity | Sync cat. | Key columns / constraints |
|---|---|---|
| `attendance_sheets` | S | `id, institute_id, sheet_type ('student','teacher'), class_id NULL, section_id NULL, batch_id NULL, attendance_date date, roster_count smallint NULL (snapshot at first marking), marked_by, notes NULL`; `uq_attendance_sheets_institute_id_class_id_section_id_batch_id_date … WHERE sheet_type='student'` (sync-spec name preserved); `uq_attendance_sheets_teacher_day (institute_id, attendance_date) WHERE sheet_type='teacher'`; `chk_attendance_sheets_scope` (student sheets require the triple; teacher sheets require NULLs) |
| `attendance_entries` | S | `id, institute_id, sheet_id, student_id NULL, teacher_id NULL, status attendance_status, remarks NULL, approval_status NULL (02 amendment — ratified, Open Q8), hlc`; `uq_attendance_entries_sheet_id_student_id … WHERE student_id IS NOT NULL`; `uq_attendance_entries_sheet_id_teacher_id … WHERE teacher_id IS NOT NULL`; `chk_attendance_entries_subject` (exactly one of student_id / teacher_id) |
| `enrollments` | M | read: roster = enrollments active on `attendance_date` (`enrolled_on <= d AND (ended_on IS NULL OR ended_on >= d)` and status was active on d) |
| `institute_settings` | R | `attendance_backdate_limit_days smallint DEFAULT 3` (typed settings column — 02 amendment, Open Q8) |

Events: `attendance.sheet.marked`, `attendance.entry.corrected`, `attendance.leave.approved`. Errors: `ATT_FUTURE_DATE`, `ATT_BACKDATE_LIMIT`, `ATT_SHEET_SCOPE_INVALID`, `ATT_NOT_ASSIGNED` (teacher marking outside own groups).

### 5.4 Permissions (ADR-5 row 6)

| Action | admin | teacher | receptionist |
|---|---|---|---|
| `attendance:create` / `attendance:update` (mark, correct) | ✔ any sheet | ✔ own groups only (DAL resolves via `teacher_assignments`); own leave request | ✔ **student sheets only** |
| `attendance:read` | ✔ | ✔ own groups + own record | ✔ students |
| `attendance:delete` | **does not exist** (ADR-5 row 6 / ADR-6): a sheet created for the wrong date/section is neutralized by correcting its entries in place (audited) — a hard DELETE has no tombstone to ship through pull and would be resurrected by `attendance.markSheet`'s natural-key upsert on rebase | — | — |
| `attendance:approve` (teacher leave) | ✔ | — | — |

### 5.5 Offline behavior

The flagship offline module. Marking, correcting, calendar and summaries all run on the mirror. Conflicts and their resolutions are fully specified by sync §6 (S-category): two offline markers for the same section-day converge to **one sheet** (natural-key upsert; `effects` returns canonical `sheet_id`), exception sets **union**, per-student overlaps resolve by **HLC LWW** with losers archived to `sync_conflicts` and surfaced in the admin review screen. Marks-vs-roster drift (student transferred on device A while device B marks them absent) resolves at rebase: an exception entry for a student with no active enrollment on that date is applied but flagged into `sync_conflicts` for review rather than rejected — attendance is testimony, not derived state.

### 5.6 Reports & exports owned

| Export | Endpoint | Formats |
|---|---|---|
| Daily absentee list (feeds SMS via `notifications`) | `GET /api/v1/exports/attendance-absentees?date` | PDF, CSV |
| Monthly register (class × day grid) | `GET /api/v1/exports/attendance-register?sectionId&month` | PDF, Excel |
| Per-student attendance statement (percentage, streaks) | `GET /api/v1/exports/attendance-student-statement?studentId&range` | PDF |
| Teacher monthly attendance summary | `GET /api/v1/exports/attendance-teacher-summary?month` | Excel |
| Low-attendance list (< threshold %) | `GET /api/v1/exports/attendance-summary?month&threshold` — no dedicated key; served as a threshold filter of the reports-pipeline `attendance-summary` key (08 §7.2) | CSV |

### 5.7 Edge cases & business rules

- **Percentage formula (binding for all consumers, incl. dashboard and report cards):** `attendance % = (present + late + 0.5 × half_day) / (school_days − leave_days)` — `late` counts as present (tracked separately as a punctuality metric), `half_day` counts half, approved `leave` is excused (removed from the denominator), `absent` counts zero. School days = days with a student sheet for that section.
- **Backdated marking policy:** marking allowed for today and up to `attendance_backdate_limit_days` (default 3) civil days back in the institute's timezone; **future dates always rejected** (`ATT_FUTURE_DATE`). Admin may backdate up to the academic session's `start_date`. **Offline nuance (binding):** the window is validated against the mutation's **HLC capture time**, not server apply time — a sheet marked on the 26th and synced on the 30th is legitimate; a sheet *created* on the 30th for the 20th is not. Violations are deterministic rejects (dead letter, visible).
- **Roster is date-sensitive:** a student enrolled on the 15th does not appear (and is not "present") on the 10th's register; withdrawal ends their presence in the denominator from `ended_on + 1`.
- No sheet ⇒ no data: a day with no sheet is not "everyone present"; summaries count only days a sheet exists (protects against unmarked-day inflation).
- Duplicate `attendance.markSheet` retries are idempotent via `(deviceId, mutationId)` — the "attendance marked twice" requirement-level worry is dissolved by protocol, not module code.

---

## 6. `dashboard` — Role-Aware Dashboard

### 6.1 Purpose & scope

The `(institute)/dashboard/page.tsx` landing surface: aggregate widgets + charts, role-filtered (admin sees all; receptionist sees a limited operational set; the teacher variant lives in `portal`, §7). Owns **no tables** — only cached aggregate queries in `features/dashboard/queries.ts` over other modules' entities, and the widget-level offline degradation contract.

### 6.2 Rendering & caching model

The page is an RSC shell (static, streams instantly under `cacheComponents`) composing one server component per widget. Each widget's aggregate is a `'use cache'` function taking `(instituteId, civilDateOrMonth)` as arguments (session resolved **outside** the cached scope), tagged via `cacheTagFor(...)` and given a `cacheLife` profile per the table below. Every widget is wrapped in a client boundary that: (a) hydrates with the server value, (b) when offline (or when `sync_state.lastServerAck` is stale), recomputes from the Dexie mirror and shows an **"as of last sync HH:mm" badge** (sync §10), (c) hides itself if the role's pull bucket lacks the source tables. Invalidation: Server Actions in source modules call `updateTag(tag)`; sync rebase handlers call `revalidateTag(tag, 'max')` via `after()` in the push Route Handler.

### 6.3 Widget-by-widget data source table

| # | Widget | Entities / aggregate | Cache tag (`cacheTagFor`) | `cacheLife` / refresh trigger | Offline source |
|---|---|---|---|---|---|
| 1 | Total students | count `students` `status='active'` (+ per-class sparkline via `enrollments`) | `students:{iid}` | `'hours'`; invalidated on admit/withdraw/promote | Dexie count (all roles that see it) |
| 2 | Active teachers | count `teachers` `employment_status='active'` | `teachers:{iid}` | `'hours'`; teacher CRUD | Dexie count (admin); **hidden offline for receptionist** (no teachers bucket) |
| 3 | Monthly income | Σ `fee_payments.amount_paisa` (confirmed, current month, institute tz) | `fees:{iid}:collections:{yyyy-mm}` | `'minutes'`; payment recorded/void/held-confirm | Dexie Σ over mirror + badge (admin, receptionist) |
| 4 | Monthly expenses | Σ `expense_vouchers` (approved, current month) | `expenses:{iid}:{yyyy-mm}` | `'minutes'`; voucher create/approve/void | Dexie Σ + badge |
| 5 | Pending fees | Σ outstanding across `fee_invoices` (issued − paid − waived) | `fees:{iid}:outstanding` | `'minutes'`; payment/invoice/discount events | Dexie Σ over mirrored invoices + badge |
| 6 | Fee-collection graph (12-mo) | `fee_payments` grouped by month | `fees:{iid}:trend` | `'hours'`; same events as #3 | Dexie group-by (coarse; badge) |
| 7 | Expense graph (by category, 12-mo) | `expense_vouchers` × category | `expenses:{iid}:trend` | `'hours'` | Dexie group-by + badge |
| 8 | Attendance summary (today) | today's `attendance_sheets`+`attendance_entries` vs active `enrollments`; unmarked-sections count | `attendance:{iid}:{yyyy-mm-dd}` | `'minutes'`; `attendance.sheet.marked` | Dexie (fully computable; **no badge needed** — mirror is the source of truth for own marks) |
| 9 | Upcoming tests (14 days) | `test_sessions` future-dated | `test-sessions:{iid}:upcoming` | `'hours'`; session CRUD/publish | Dexie (admin, teacher-own); hidden offline for receptionist |
| 10 | Upcoming birthdays (7 days) | `students.date_of_birth`, active students only, month-day window in institute tz (Feb-29→Feb-28 rule); teachers excluded — 02's `teachers` has no DOB column (Open Q6) | `students:{iid}:birthdays:{yyyy-mm-dd}` | `'days'` (keyed by civil date argument, so it naturally rolls at institute midnight) | Dexie scan (small n) |
| 11 | Recent announcements | top 5 `announcements` targeted at the viewer | `announcements:{iid}` | `'minutes'`; publish/expire | Dexie (R bucket, all roles) |
| 12 | Notifications (unread count + list) | `notifications` per user — **per-user ⇒ never `'use cache'`**; Route Handler `GET /api/v1/notifications?unread=1` + React Query | — (uncached) | React Query `staleTime` 30 s, refetch on focus | **Online-only** (category O); offline shows last React Query cache with badge |
| 13 | Quick actions | static, from the permission catalog in `src/lib/permissions/` | — (static shell) | never | Fully offline (catalog ships in bundle, ADR-5) |

Receptionist limited set: #1, #3, #5, #8, #11, #12, #13. Admin: all. (Teacher: portal dashboard, §7.)

### 6.4 Permissions, offline, reports

`dashboard:read` — admin full, receptionist limited (row 1 of the matrix); enforced by widget-level permission checks in the RSC shell (widgets a role can't read are not rendered — not merely hidden). Offline behavior is per-widget (table column). The dashboard owns **no exports** — every number links through to the owning module's screen/report.

### 6.5 Edge cases

- Financial widgets must never mix held payments into income: `status='held'` (sync §6 G1) is excluded from #3/#6 and shown as its own admin pill ("N payments awaiting review") sourced from `fee_payments` `status='held'` — that pill is also the entry point to the duplicate-resolution queue.
- Month boundaries resolve in the institute's IANA timezone (ADR-8) — the `yyyy-mm` cache-key argument is computed server-side from `institute_settings.timezone`, outside the cached scope.
- All-time aggregates are intentionally absent; every widget is bounded (month/12-mo/7-day) so mirror recomputation stays cheap on low-end devices.

---

## 7. `portal` — Teacher Portal

### 7.1 Purpose & scope

The teacher-facing composition surface under `(institute)/portal/`. It owns **no tables and no new permissions** — it re-exposes `attendance`, `students` (read, own groups), `subjects`/`classes` (read), `marks`/`test-sessions` (own), `announcements` (read), own `teachers` profile, own salary slips (R bucket), and `notifications` — everything scoped through `teacher_assignments`. Matrix row 15: teacher full (own data); admin `R` (oversight — an admin can open any teacher's portal view read-only, plainly bannered, no impersonation needed since it's read-only composition); receptionist none.

### 7.2 Key screens & flows

| Screen | Route | Composes | Path type |
|---|---|---|---|
| Portal dashboard | `(institute)/portal/page.tsx` | today's periods (from `class_schedules`), unmarked-register nudges, pending marks entry, own attendance %, announcements | Offline |
| My classes → roster | `(institute)/portal/classes/page.tsx`, `…/classes/[assignmentId]/page.tsx` | `teacher_assignments` → `enrollments` → `students` | Offline |
| Mark attendance | `(institute)/portal/attendance/page.tsx` | §5 register, pre-filtered to own groups | Offline |
| My attendance + leave request | `(institute)/portal/my-attendance/page.tsx` | own `attendance_entries`; leave-request flow (§5.2) | Offline (request queues) |
| Tests & marks entry | `(institute)/portal/tests/…` | `test-sessions`, `mark_entries` (docs for modules 12–13) | Marks entry offline (S-category); test creation online |
| Profile & salary slips | `(institute)/portal/profile/page.tsx` | `teachers` (self), salary slips (R bucket, own) | Offline read |

Portal routes reuse `features/attendance`, `features/marks`, etc. components with the teacher scope pre-bound — no duplicated UI trees. Route-level gating: the `(institute)/portal/layout.tsx` verifies role `teacher` (or admin-oversight with explicit `?as=teacherId` + banner) in the DAL; `proxy.ts` only does the optimistic redirect.

### 7.3 Offline behavior

The teacher's pull bucket (sync §5) is exactly the portal's working set: assigned groups' students/attendance/tests/marks, own profile + slips, structure tables — **no fee or expense data ever reaches a teacher device**. Offline: mark attendance, enter marks, browse rosters, submit leave requests, read announcements/slips. Conflicts inherit from §5 (attendance) and the marks module's per-cell merge. Scope changes mid-offline resolve via `scopeVersion` reset on next contact (§2.5).

### 7.4 Reports & exports owned

None owned; the portal deep-links to `attendance` and `marks` exports filtered to own groups (server re-checks scope on every export request — the query param is a convenience, never an authority).

### 7.5 Edge cases

- A teacher with zero active assignments (new hire, or mid-offboard) sees an empty-state portal, not an error; nudge widgets render only for groups with a timetable slot today.
- "Unmarked register" nudges derive from `class_schedules` ∩ missing `attendance_sheets` for today — computed from the mirror, so the nudge works offline.
- Admin oversight view never writes: all mutation affordances are disabled; a real intervention (correcting a sheet) happens in the admin's own `attendance` module where their `attendance:update` applies.

---

## Open questions

1. **`master.create` / `students.admit` ratification (sync spec owner).** Sync §4 defines `master.update` for category M; this doc requires a creation counterpart with table hooks for business-number allocation (`roll_no` for enrollment rows created by transfer/re-admission), the aggregate admission mutation `students.admit` (06 §5.4, 08 §1.5) whose handler allocates `admission_no` + `roll_no`, and per-kind provisional local counters (`admission`, `roll`) alongside `localReceiptSeq`. Please ratify naming and counter placement in `sync_state` — ADR-3 assigns provisional-format ownership to the sync spec.
2. **New tables → sync categories.** Proposed (matching 02-database Open Q1): `student_subjects` and `student_phones` → M (whitelisted; needed for offline admission); `class_schedules` → R all-roles bucket; `teacher_qualifications`, `teacher_salary_revisions`, `teacher_documents`, `teacher_performance_notes`, `student_notes` → O. Needs sync-spec confirmation.
3. **`attendance:delete` vs ADR-6 — resolved.** Foundations amended: `D` is dropped from the ADR-5 attendance row, and ADR-6 now states attendance is never deleted (a hard delete cannot propagate to offline mirrors and would be resurrected by `attendance.markSheet`'s natural-key upsert). Wrong-date/wrong-section sheets are corrected in place per §5.4.
4. **Attendance percentage weights** (late = present, half-day = 0.5, leave excused from denominator) are asserted here as binding; confirm with the academy owner before report cards (module 13) consume them, and decide whether they should be `institute_settings` knobs.
5. **Teacher self-marking:** the matrix gives teachers `attendance:create (own)`. I interpreted "own" for *teacher* attendance as leave-request-only (admin marks the daily teacher sheet). If teachers should self-check-in, the teacher sheet needs a self-entry path with the same S-merge.
6. **Birthday widget is students-only** (`students.date_of_birth`). Including teachers would require adding a `date_of_birth` column to `teachers` — an expand-only 02 amendment; cheap if the owner wants it.
7. **Bulk promotion online-only** — sync §10's offline list doesn't mention promotion, so this is a module-level call, not a spec deviation; flagging for visibility since it constrains the year-rollover day to connectivity.
8. **Amendments requested against `02-database.md`** (all expand-only per 02 §16.2 — new enum values / nullable columns, no renames): (a) add `'transferred'` to `enrollment_status` for mid-batch section/class transfers (§3.2); (b) add `attendance_entries.approval_status` (`'pending'|'approved'|'rejected'`, NULL for ordinary entries) for the teacher leave-request flow (§5.2); (c) add `institute_settings.attendance_backdate_limit_days smallint NOT NULL DEFAULT 3` (§5.3) — settings are typed columns per 02 §2.2. **(a) and (b) are resolved** — ratified into 02 as expand-only amendments in this change set (specs remain in §3.2 / §5.2 here). (c) is still pending; until ratified, 02's schema is canonical and the backdate-limit setting is blocked on the amendment, not on a fork of the schema.
