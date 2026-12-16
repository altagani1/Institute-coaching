# 08 — Module Design: Finance, Assessment & Communications

**Status:** Accepted · **Date:** 2026-07-26 · **Scope:** Detailed design for modules `fees` (6), `expenses` (7), `announcements` (10), `question-bank` (11), `test-sessions` (12), `marks` (13), `reports` (15) per ADR-10 build order.
**Conforms to:** `00-foundations.md` (binding), `context/sync-decision.md` (binding for all offline/versioning/numbering semantics), `context/nextjs16-brief.md`.
**References:** notifications engine contract → `09-notifications.md`; AI paper generation → `10-ai.md`; core-module designs (students, classes, attendance, teachers, portal) → `07-modules-academic.md`.

---

## 0. Conventions shared by these modules

### 0.1 Scheduled jobs infrastructure

All jobs in this document are entries in the **platform cron catalog owned by 09 §5** (the D7 hybrid: "Vercel Cron is the schedule, QStash is the delivery queue"): scheduled ticks are `vercel.json` crons hitting `GET /api/v1/cron/<job_key>` Route Handlers behind `Authorization: Bearer CRON_SECRET` (an additive extension of the `api/v1` tree in ADR-1). QStash is the work queue only — per-message delivery work like 09's SMS batches rides `POST /api/v1/jobs/<job_key>` (`Upstash-Signature`-verified); **no job in this document is QStash-delivered**. Handlers are thin: they delegate to `src/server/jobs/<job_key>.ts`, which calls this document's services. Every invocation acquires its row in **`job_runs`** — the platform run-ledger defined in 09 §2.2 (`uq_job_runs_job_key_institute_id_period_key` makes re-ticks no-ops; crons have no retries, so the next tick re-attempts any period lacking a succeeded run); this document defines no competing shape.

Jobs are **idempotent by DB constraint, not by job bookkeeping** (constraints named per job below); `job_runs` exists for observability and the hourly-gate lock. Daily "local morning" jobs run **hourly** and select only institutes whose local time just entered the target hour (09 §5.1, ADR-8).

Because jobs run in Route Handlers, cache invalidation from jobs uses `revalidateTag(tag, 'max')`; Server Actions use `updateTag(tag)` (Next 16 brief §4).

### 0.2 Cache tags for these modules

All tags come from 03 §4.1's binding grammar via the `cacheTagFor` helper (`src/lib/cache-tags.ts`, 07 §0): `{module}:{instituteId}` for a module's collection scope, `{module}:{instituteId}:{qualifier}` for narrower scopes — the institute id is always the **fixed second segment** (cached scopes receive `instituteId` as an argument, never from `cookies()`).

| Tag | Read sites (`'use cache'` + `cacheTag`) | Invalidated by |
|---|---|---|
| `fees:{instituteId}:summary` | dashboard fee widgets, collection charts | payment/void/invoice actions (`updateTag`), sync appliers + jobs (`revalidateTag`) |
| `fees:{instituteId}:ledger:{studentId}` | ledger, open invoices, credit balance | same writers, narrowed |
| `fees:{instituteId}:defaulters` | defaulter list, aging | dues/late-fee jobs, payments |
| `expenses:{instituteId}:summary` | expense charts, category totals | voucher record/approve/void, recurring job |
| `announcements:{instituteId}` | announcement lists | announcement actions, publisher job |
| `question-bank:{instituteId}:questions:{subjectId}` | bank browse, paper builders | question CRUD actions |
| `test-sessions:{instituteId}:{sessionId}` | session detail, test grids | session/test actions |
| `marks:{instituteId}:results:{sessionId}` | result sheets, report cards | publish/republish action |
| `reports:{instituteId}:pl` | P&L, revenue trend | monthly-close job |

Offline-capable screens **never** rely on these caches — they read Dexie via `useLiveQuery` (sync spec §2). Tags serve online-only screens (admin desktop, reports, dashboards).

### 0.3 Document generation libraries (decision)

| Output | Library | Why / rejected |
|---|---|---|
| Receipts, report cards, mark sheets, tabular report PDFs, **question papers** (incl. Urdu RTL/Nastaliq) | `@react-pdf/renderer` — **the single PDF engine** per 03 §9.2 (server-side, in exports Route Handlers; templates in `src/server/pdf/templates/`) | Pure JS, no headless browser, streams via `renderToStream`, shares `lib/money.ts`/date formatting. Rejected `pdfkit` (imperative layout drudgery), `jspdf` (client-side, weak tables). Urdu Nastaliq shaping is guarded by 03 §9.2's CI golden-sample test; only if that fails visual review do the affected templates move to the **named escape hatch** — `playwright-core` + `@sparticuz/chromium` in one isolated route (a template swap, not an architecture change, and 12's package table + risk R5 must be amended in the same PR). |
| Desk printing (receipt at counter, incl. **offline provisional slips**) | Print-CSS HTML component (`80mm` thermal + `A5` variants) + `window.print()` | Must work with zero server. The PDF and print-CSS templates share one layout definition in `src/features/fees/components/receipt-layout.tsx`. |
| XLSX | `exceljs` (streaming `WorkbookWriter`) | De-facto standard; streams large exports. Rejected `xlsx`/SheetJS (license/maintenance concerns). |
| CSV | Hand-rolled RFC-4180 streaming writer (03 §9.2) | ~40 lines, no dependency, pipes into the Response. Rejected `csv-stringify` (a package for a solved problem; absent from 12's package table). |

Fonts embedded once via `src/server/pdf/engine.ts` (03 §9.2): Noto Sans, Noto Nastaliq Urdu.

### 0.4 Sync-category assignments for tables introduced here

Every table these modules touch is defined — with its sync category — in `02-database.md`; **02 is the schema anchor and this document defines no competing shapes**. The genuinely *new* tables this document introduces (all landed as explicit 02 amendments in this change set — Open questions #2, resolved) slot into the sync spec's **existing** categories and mechanisms (no new semantics): **R** += `finance_periods` (mirrored so the client-side closed-period guard works offline); **O** += `late_fee_applications`, `fee_follow_ups`, `monthly_finance_summaries`, `announcement_reads` (online-only screens, never mirrored). `job_runs` is the platform table already defined in 09 §2.2.

---

## 1. Module 6 — `fees` (error prefix `FEE`, highest-priority module)

### 1.1 Purpose

Bill every student the right amount at the right time (recurring monthly items + one-off admission/registration/exam charges), collect money online and offline with correct receipts, keep an exact append-only ledger, and drive reminders/defaulter workflows. Money handling follows ADR-7 (integer paisa `BIGINT`), ADR-6 (payments never deleted, void-only), and sync spec §6 (receipt numbering, held duplicates) **verbatim**.

### 1.2 Data model

All fee tables are physicalized in **02 §6** — this document adds no competing definitions. The shapes that drive the flows below (abridged from 02):

```
fee_structures(id, institute_id, name, class_id uuid NULL /*NULL = institute-wide default*/,
               batch_id uuid NULL, effective_from date, superseded_by uuid NULL, …)
-- Category R (sync spec §4): effective-dated rows, edited ONLINE ONLY — new pricing = new row, never UPDATE amounts.
fee_structure_items(id, fee_structure_id, item_type /*monthly|admission|registration|exam|other*/,
                    label text, amount_paisa bigint, recurrence /*monthly|one_time|annual*/, …)

student_fee_assignments(id, enrollment_id UNIQUE, fee_structure_id, notes, …)   -- Category R
student_discounts(id, institute_id, student_id, kind /*percent|fixed*/, percent_bp int NULL,
                  amount_paisa bigint NULL, applies_to fee_item_type NULL /*NULL = all items*/,
                  reason /*scholarship|sibling|staff_child|financial_aid|other*/, reason_note,
                  approved_by uuid, effective_from date, effective_to date NULL, …)   -- Category R, fees:approve

fee_invoices(id, institute_id, student_id, enrollment_id, invoice_no /*number_sequences kind 'invoice'*/,
             period date NULL /*first-of-month for monthly; NULL for ad-hoc*/, due_date date,
             gross_paisa, discount_paisa, fine_paisa, net_paisa /*= gross − discount + fine*/,
             paid_paisa /*denormalized, maintained transactionally*/,
             status /*'issued'|'partially_paid'|'paid'|'cancelled'*/, …)
-- uq_fee_invoices_student_period WHERE period IS NOT NULL AND status <> 'cancelled'   ← dues-job idempotency
-- Category R: server-generated, pull-only (sync spec §4).

fee_invoice_items(id, institute_id, invoice_id, line_type /*'charge'|'discount'|'fine'*/,
                  label text, amount_paisa bigint /*always positive; sign implied by line_type*/,
                  structure_item_id uuid NULL, discount_id uuid NULL, late_fee_rule_id uuid NULL, …)

fee_payments(id /*client UUIDv7*/, institute_id, student_id, intended_invoice_id uuid NULL /*capture-time hint*/,
             receipt_no text NULL, provisional_receipt_no text NULL,   -- sync spec §6, both persist
             amount_paisa bigint /*CHK > 0; frozen by column grants*/,
             method /*cash|bank_transfer|jazzcash|easypaisa|cheque|card|other*/, method_ref,
             status /*'confirmed'|'held'|'voided'*/, held_reason text NULL /*FEE_POSSIBLE_DUPLICATE*/,
             collected_at timestamptz /*capture time*/,
             recorded_at timestamptz /*server apply time — the financial ordering clock (sync §9)*/,
             device_id uuid NULL, notes text, …)
-- Category F: append-only, NO DELETE grant, never soft-deleted (ADR-6).

payment_allocations(id, institute_id, payment_id NOT NULL, invoice_id, amount_paisa bigint /*CHK > 0*/,
                    UNIQUE(payment_id, invoice_id), …)
-- Category R: derived server-side, pulled so offline devices can compute invoice balances.
-- Strictly positive, always payment-sourced; rows are removed only by void compensation (02 §6.7).
-- There is NO credits table (02 §6.6 rejects one as "a second balance that can disagree with the first"):
-- a student's advance credit ≡ SUM(confirmed payments) − SUM(allocations), i.e. the unallocated remainders.

payment_voids(id, institute_id, payment_id UNIQUE, reason text, approved_by uuid, …)  -- Category F (sync spec §4)
late_fee_rules(id, institute_id, name, class_id uuid NULL /*NULL = institute default*/, grace_days,
               kind /*'fixed'|'per_day'|'percent'*/, amount_paisa bigint NULL, percent_bp int NULL,
               cap_paisa bigint NULL, is_active boolean, …)                            -- Category R (02 §6.3)
```

New tables introduced by this document — landed as explicit 02 amendments in this change set (Open questions #2, resolved), not a parallel schema:

```
late_fee_applications(id, institute_id, invoice_id, rule_id, applied_on date, item_id uuid,
                      UNIQUE(invoice_id, rule_id, applied_on))                        ← daily idempotency [O]
fee_follow_ups(id, institute_id, student_id, note text, promised_on date NULL, created_by, …)   -- [O]
finance_periods(id, institute_id, period date /*first-of-month*/, status text /*'open'|'closed'*/,
                closed_by uuid NULL, closed_at timestamptz NULL, UNIQUE(institute_id, period))   -- [R]
```

`number_sequences` kinds used by this module: `receipt`, `invoice` (invoice numbers need no provisional form — invoices are only ever created server-side).

### 1.3 Fee structure resolution & discount application order (binding)

For student *S* (active enrollment *E*), billing period *P* (first day of month in institute TZ):

1. **Structure** — first match wins: (a) the structure named by `student_fee_assignments` for E; (b) the `fee_structures` row for (class, **batch**) effective at P; (c) (class, batch NULL); (d) the institute-wide default (class NULL). No match → nothing billed.
2. **Base lines** — every `fee_structure_items` row with `recurrence='monthly'` becomes a `charge` line (one-off items are billed by the flows in §1.5, never by the monthly job).
3. **Percentage discounts** — every active `student_discounts` row covering P whose `applies_to` matches the item type (or is NULL): each computes `round_half_up(base × percent_bp / 10000)` **on the step-2 base** (not compounding), summed, capped at base.
4. **Fixed discounts** — `kind='fixed'` amounts subtracted after percentages.
5. Floor at 0. Every discount is a separate `discount` line naming its `discount_id` — the invoice is self-explaining; derived amounts are stored, never recomputed (ADR-7).

Scholarships are `student_discounts.reason = 'scholarship'` (typically `percent_bp = 10000`, which is also how a full waiver is expressed) — same machinery, separate reporting bucket. Granting/ending any discount requires `fees:approve` (ADR-5: admin only) and is **online-only** (sync spec §10).

**Rejected:** compounding percentage discounts (order-dependent, unexplainable to a parent); per-invoice ad-hoc discounts without a `student_discounts` row (unreportable — true exceptions get a compensating `discount` line via `waiveFine`, `fees:approve`); a separate per-student waiver/override table (a 100%-discount row plus a bespoke structure assignment already cover both cases with one mechanism).

### 1.4 Monthly dues generation job — `generate-monthly-dues` (09 §5.2)

Hourly-gated (09 §5.1: fires at local 00:30 on day 1); for each active institute with no completed `job_runs` row for (job, institute, period):

1. Load active enrollments (class/section/batch) in pages of 500; process each page in one transaction via `src/server/services/fees/billing.ts`.
2. Per student: resolve monthly items (§1.3) → skip if resolved set empty → insert `fee_invoices` (`period` = first-of-month date, `due_date = period + (institute_settings.fee_due_day − 1)`, default 10) + items. `ON CONFLICT (uq_fee_invoices_student_period) DO NOTHING` makes reruns/crash-resumes safe; `job_runs.stats` records the last student page.
3. **Auto-apply credit** (02 §6.6): if the student has unallocated payment remainders, allocate the new invoice from open remainders **oldest `recorded_at` first** — `payment_allocations` rows in the same transaction, up to `net_paisa`. Advance payments silently settle the new month; no credits table is involved, so no second balance can drift.
4. Allocate `invoice_no` from `number_sequences (kind='invoice')` inside the same transaction (`UPDATE … RETURNING`, ADR-3).
5. Bump `institute_sync_counters` per sync spec §3.1 (all writes go through the services layer, so pulled invoices reach offline devices), emit `fees.invoice.generated` (one admin digest event per 09 §3.1), `revalidateTag` on `fees:*` tags.

**Proration policy:** mid-month admissions bill per `institute_settings.proration ∈ 'none' | 'half' | 'daily'` (settings column landed in the 02 amendment, Open questions #2; default `'none'` — first full month billed; Pakistani academies overwhelmingly bill whole months). Admission-time invoices are issued by the admission flow, not this job (§1.5).

**Rejected:** generating invoices lazily at first payment (outstanding/defaulter/reminder logic all need dues to exist as rows); generating a year of post-dated invoices upfront (structure changes would orphan them; effective-dating solves repricing instead).

### 1.5 One-off fees

- **Admission + registration:** the students module's admission service calls `services/fees/issueOneOffInvoice()` in the **same transaction** as student creation (cross-module composition happens in `src/server/services`, not between features) — an ad-hoc invoice (`period` NULL) whose `charge` lines come from the structure's `one_time` items (`item_type` admission/registration). Offline admissions (category M creation) cannot mint invoices locally — the sync rebase handler for `students.admit` issues them server-side at apply; the receptionist sees them on next pull. The admission screen shows "admission fee invoice will issue on sync" for offline captures.
- **Exam fees:** bulk action on a test session (`/test-sessions/[id]` → "Issue exam fee"): one ad-hoc invoice per enrolled student of the session's class-sections, amount from the structure's `exam` item or an entered override. Idempotent via a pre-check inside the batch transaction (an existing non-cancelled exam invoice for that student + session skips).
- **Fines:** `applyFine` (admin `fees:update` — receptionists have no `fees:update` per ADR-5, which is the enforcement point) adds a `fine` line to a named open invoice, or mints a standalone ad-hoc fine invoice when none is open — standalone so the ledger shows it discretely and it can be cancelled independently. `waiveFine` adds the compensating `discount` line (`fees:approve`).

### 1.6 Payments, allocation order, advance credit

**Collection flow (`/fees/collect`, POS-style, fully offline-capable):** search student → screen shows open invoices (balance = `net_paisa − Σ allocations`), credit balance (= Σ confirmed payments − Σ allocations, computable offline from the mirrored rows), and total outstanding → cashier enters amount (and may pin a specific invoice) → allocation preview → confirm → receipt prints.

**Allocation order (binding):**
1. If the cashier pinned an invoice, allocate to it first (`intended_invoice_id` records the capture-time hint; the sync push `fees.recordPayment` carries `invoiceId`, matching sync spec §5's example — allocations remain authoritative, 02 §6.5).
2. Remainder auto-allocates to open invoices **oldest `due_date` first**, then `created_at` — late fees are already invoice lines, so "oldest first" naturally clears fines and arrears before current dues.
3. Surplus stays **unallocated** — the unallocated remainder *is* the advance credit (02 §6.6); an explicitly captured advance (no open invoices) simply allocates nothing. There is no credit entry to write and no second balance to reconcile. Sync spec §6 governs the cross-device duplicate case: suspected duplicates are **held** — no allocation, no receipt number.
4. Allocations are computed **server-side** in the payment transaction (`services/fees/payments.ts`, reached solely through the `fees.recordPayment` rebase handler — payments ride the outbox even when online, 03 §1.1). The offline client renders an optimistic allocation preview against its mirror and marks affected invoices `_pending`; authoritative `payment_allocations` rows arrive via pull and replace it. Two offline cashiers' allocations therefore never conflict — allocation is derived state, single-writer at the server.

**Outstanding computation:** per student = `Σ max(net_paisa − paid_paisa, 0)` over non-voided invoices; **advance credit is displayed separately, never netted silently** (netting hides that a refundable credit exists). `paid_paisa`/`status` are denormalized in the same transaction as each allocation; the month-end job re-derives them from `payment_allocations` as an invariant check (§1.10). Institute-wide aggregates read a `'use cache'` query tagged `fees:{instituteId}:summary`, `cacheLife('minutes')`.

### 1.7 Receipts & numbering

Entirely per sync spec §6 — restated here only as UI contract: offline receipts print `PRV-{deviceCode}-{seq}` with QR of the payment UUID and the provisional footer; online receipts and post-sync reprints show the official `RCP-…` number with the provisional as a searchable alias; the push ack's `effects.receiptNo` live-updates any open receipt view. Receipt content: institute header, number, date (`collected_at`), student (name, admission no, class-section-batch), allocation lines per invoice (period/kind + amount), method, amount in words (`src/lib/money.ts`), remaining outstanding **as of this device's knowledge** (offline caveat printed: "balance as of last sync"), cashier name. PDF archival copy via `GET /api/v1/fees/receipts/{paymentId}.pdf` (03 §10.2, online).

### 1.8 Student ledger

`/fees/ledger/[studentId]` — chronological union per 02 §6.9's `student_ledger_entries` view: invoices (debit `net_paisa`, cancelled excluded), confirmed payments (credit, grouped allocations, receipt no), voids (reversal marker via payment status + `payment_voids`), running balance as a window function; the unallocated-remainder credit is shown as a separate closing line, never netted. Online: DAL read over the view, tagged `fees:{instituteId}:ledger:{studentId}` (03 §4.2). Offline: the same union computed in Dexie from mirrored `fee_invoices` + `fee_payments` + `payment_allocations` (all in the receptionist/admin pull buckets). Exportable as PDF/CSV (report `student-ledger`, §7).

### 1.9 Late fees, defaulters, reminders

**Late-fee job `apply-late-fees`** (daily hourly-gate after the dues job; in 09 §5.2's catalog — Open questions #2, resolved): for each active `late_fee_rules` row, select overdue unpaid invoices past `due_date + grace_days`; apply per kind — `fixed` (one `fine` line ever), `per_day` (one `fine` line per elapsed day, `cap_paisa` bound), `percent` (`round_half_up(balance × percent_bp/10000)` once). Lines carry `late_fee_rule_id` provenance; idempotency = `late_fee_applications` unique key. Waiver = compensating `discount` line (`waiveFine`, `fees:approve`, audited). Late fees mutate the invoice (raising `fine_paisa`/`net_paisa`), never the payment — payments stay immutable facts.

**Defaulters** (`/fees/defaulters`): a student is a defaulter iff any non-voided invoice has balance > 0 past `due_date + grace_days`. Screen: aging buckets (1–30 / 31–60 / 61+ days, computed from oldest overdue `due_date`), filters (class/section/batch, min amount), inline `fee_follow_ups` (promise-to-pay notes), bulk "send reminder now", export (report `defaulters-aging`). Inactive students with balances stay listed (flagged) — deactivation never erases debt.

**Reminder automation — fees produces events; 09 owns everything from the event onward.** Fees never talks to an SMS provider and never enqueues messages itself. The `fee-reminders` job (09 §5.2: hourly gate → local 09:00) selects unpaid/partially-paid invoices whose stage date equals the institute-local date — stages default **[-3, 0, +3, +7, +14] days** relative to `due_date`, overridable per institute (`institute_settings.fee_reminder_stages`) — and emits one event per (invoice, stage) into 09's transactional outbox:

```ts
emitEvent(tx, {
  eventType: 'fees.reminder.triggered',
  entityType: 'fee_invoice', entityId: invoiceId,
  payload: { stage, studentId, amountDuePaisa, dueDate },
  dedupeKey: `fees.reminder.${stage}:${invoiceId}`,       // 09 §5.2's exact idempotency key
})
```

Fan-out rules, guardian resolution (grouped by phone — one SMS per guardian enumerating all children), templates (`fees.reminder.<stage>`), scheduling windows, quotas, retries, delivery webhooks, and opt-outs are all owned by `notifications` (09 §3.1/§5.2). The ladder stops when the invoice settles (09's fan-out re-checks the balance at send time), and the final stage escalates to an admin in-app defaulters alert. Manual "send reminder now" from the defaulter screen emits the same event with a `:manual:<n>` dedupe suffix, rate-limited via `@upstash/ratelimit`.

### 1.10 Held payments & monthly reconciliation

- `/fees/held-payments` (admin): resolution surface for sync spec G1 — **confirm** (receipt number allocated *at confirmation*, then normal allocation/credit) or **void-refund** (never numbered, no sequence gap). Held payments older than 7 days block monthly close.
- **Month-end reconciliation** runs inside the monthly close (§2.2, admin action) with fee invariants: (1) `fee_invoices.paid_paisa = Σ payment_allocations` per invoice; (2) `Σ allocations(payment) ≤ amount_paisa` per payment (the shortfall is that payment's advance-credit remainder, 02 §6.6); (3) no allocations reference held or voided payments; (4) receipt sequence contiguous (`number_sequences.next_value − 1` = max allocated, count matches confirmed+voided payments — voided receipts stay in the book); (5) no unresolved held payments; (6) `sync_devices` with `last_seen_at` older than period end and non-empty outboxes → **warning** ("possible unsynced cash"), listed, not blocking. Violations of 1–4 abort the close with `FEE_RECONCILIATION_FAILED` + details.

### 1.11 Screens, actions, permissions, offline

**Routes** (`src/app/(institute)/fees/`): `page.tsx` (today's collections + quick actions), `collect/`, `invoices/`, `ledger/[studentId]/`, `structures/`, `discounts/`, `defaulters/`, `held-payments/`, `policies/` (late fees).

| Server surface | Kind | Permission | Online-only? |
|---|---|---|---|
| `fees.recordPayment` | **OB** outbox mutation only (03 §1.1/§10.2): enqueued to the Dexie outbox even when online (sync spec §5.2 single write path), replayed via `/api/v1/sync/push` into its rebase handler — **no Server Action exists** | `fees:create` | No (F) |
| `voidPayment` | Action only | `fees:approve` | **Yes** (sync spec §10) |
| `resolveHeldPayment` (`confirm \| void`) | Action | `fees:approve` | Yes |
| `applyFine` / bulk exam-fee issuance (§1.5) | Action | `fees:update` | Yes |
| `createFeeStructure` / `updateFeeStructure`, `applyDiscount` / `applyScholarship`, `endDiscount`, `waiveFine`, `refundCredit` | Actions (names per 03 §10.2) | `fees:update` / `fees:approve` (discounts, waivers, refunds) | Yes |
| `GET /api/v1/fees/receipts/{paymentId}.pdf` | Route Handler | `fees:read` | Yes |
| jobs: `generate-monthly-dues`, `apply-late-fees`, `fee-reminders` | Vercel Cron ticks — `GET /api/v1/cron/<job_key>` (§0.1, 09 §5) | `CRON_SECRET` bearer | — |

Roles (ADR-5 row 7): admin C R U D A; receptionist **C R only** (collects payments, reads everything fee-side in-tenant, cannot void/discount/edit structures); teacher none; super_admin via impersonation.

**Offline behavior:** collection + provisional receipt printing + ledger + open-invoice views fully offline (receptionist pull bucket per sync spec §5). Structures, discounts, voids, held-resolution, exports: online-only. Client-side guard: entering a payment dated into a **closed** `finance_periods` month is blocked locally (periods are mirrored, category R).

### 1.12 Edge cases

- **Void of an already-synced, numbered receipt (required case):** admin-only, online. One serializable transaction per 02 §6.7: insert `payment_voids`; set payment `status='voided'` (receipt number **retained** — gapless book shows a VOID entry, reprint renders a diagonal "VOIDED" watermark + void reason/actor); **delete the payment's `payment_allocations`** while decrementing each touched invoice's `paid_paisa` (status recomputed; invoices reopen). Because advance credit is only ever a payment's unallocated remainder, "credit later consumed by a new invoice" is just another allocation *of this payment* and reverses the same way — no chain-walking, no second ledger. If the credit was already **refunded in cash** (a refund-invoice allocation exists, below), the void aborts with `FEE_CREDIT_ALREADY_CONSUMED` — the admin must record a recovery manually, because money already left the till. Audit rows for every leg; `fees.payment.voided` emitted; parent optionally SMS-notified.
- **Refunds:** `refundCredit` (`fees:approve`) settles the unallocated remainder against an ad-hoc **refund invoice** (single `charge` line "Advance credit refund" — the allocation makes the derived credit drop to zero within 02's schema) and auto-drafts an expense voucher in system category "Fee refunds" (§2) in the same transaction, so both the credit derivation and the cash book reconcile. Cash-basis P&L nets correctly for free (collections in, refund voucher out); the refund invoice is tagged out of billed-dues reporting.
- **Two offline cashiers, same student:** sync spec §6 governs — both payments are facts; same-period cross-device pairs within 7 days go to held.
- **Structure changed mid-year:** effective-dated rows reprice only future generations; issued invoices are immutable except through lines (`fine`/`discount`).
- **Student changes section/class mid-month:** current invoice stands (billed against period-start enrollment); next generation follows the new enrollment.
- **Sync payment arriving after month close:** applied normally (never reject cash facts) — `recorded_at` (server apply time) falls in the current open period while `collected_at` keeps capture time; the reconciliation report lists cross-period postings (payments whose `collected_at` month is closed) so the owner can annotate the books.

---

## 2. Module 7 — `expenses` (error prefix `EXP`)

### 2.1 Purpose & data

Categorized outflow tracking with voucher-grade auditability (append-only, void-only — ADR-6), recurring schedules, invoice attachments, and a monthly close shared with fees.

All expense tables are physicalized in **02 §7**; the shapes that matter here (abridged):

```
expense_categories(id, institute_id, name, is_system boolean, deleted_at, …)
-- 10 system categories seeded per institute (02 §17.2); "Fee refunds" is added to that seed list (02 amendment)
expense_vouchers(id /*client UUIDv7*/, institute_id, category_id, voucher_no text NULL,
                 provisional_voucher_no text NULL, amount_paisa /*CHK > 0, frozen by grants*/,
                 expense_date date, payee_name, description, method, method_ref,
                 recurring_template_id uuid NULL, status /*'confirmed'|'voided'*/,
                 voided_at NULL, voided_by NULL, void_reason NULL, device_id uuid NULL, …)   -- Category F
-- Voucher voids are IN-ROW columns, deliberately NOT a voids table (02 §7.2): voucher voids are
-- online-only single events with no sync-mutation identity to preserve; audit_logs is the trail.
expense_attachments(id, institute_id, voucher_id, file_id, …)                                -- [O]
recurring_expense_templates(id, institute_id, category_id, label, amount_paisa,
                 frequency /*monthly|quarterly|yearly*/, day_of_month, auto_post boolean,
                 is_active, last_generated_period date /*generator idempotency watermark*/, …)  -- [O]
```

New (landed as 02 amendments, Open questions #2): `approved_by uuid NULL` / `approved_at timestamptz NULL` review columns on `expense_vouchers` (approval is a **review flag**, not a status — 02's `voucher_status` enum stays `'confirmed'|'voided'`), the `auto_post` template column, and:

```
monthly_finance_summaries(id, institute_id, period date, UNIQUE(institute_id, period),
                 fees_billed_paisa, fees_collected_paisa, fees_outstanding_paisa,
                 expense_total_paisa, expense_by_category jsonb, net_paisa, computed_at, …)   -- [O]
```

Voucher numbers: `number_sequences (kind='voucher')`, allocated at server apply exactly like receipts; offline vouchers carry `PRV-…` provisional references under the sync spec's mechanism (see Open questions #1 re: prefix ratification).

### 2.2 Flows

- **Record voucher** (`/expenses/new`): category, amount, date, payee, method, optional attachment. Vouchers land as `confirmed` — the cash left regardless (rejected: blocking spend on approval — the electricity bill was paid either way). Admin `approveVoucher` (`expenses:approve`) stamps `approved_by`/`approved_at` — a **review gate, not a spend gate**. Charts/P&L count all confirmed vouchers, but **monthly close requires every voucher in the period to carry `approved_at`**.
- **Teacher salary — the payroll workflow is owned here, end-to-end** (07 §4.1 owns only the salary *terms*: `monthly_salary_paisa` + `teacher_salary_revisions`). Monthly flow, admin-initiated from `/expenses/salaries` (deliberately **not** a cron — paying salaries is a human decision; the dashboard raises a "process salaries" task when a new month opens): `processTeacherSalary` (03 §10.2: `expenses:create` + `teachers:read`) reads each active teacher's salary as of the period (via `teacher_salary_revisions`) and creates a **`salary_payslips`** row per teacher (02 §4.8) — `status='draft'`, gross prefilled, allowances/deductions entered per teacher on the processing screen (`net = gross + allowances − deductions`, DB CHK). State machine **`draft → approved → paid`**: *approve* (`expenses:approve`) locks the figures; *pay* creates the linked expense voucher (system category `teacher_salary`, referenced by `salary_payslips.expense_voucher_id`) in the same transaction, sets `status='paid'`/`paid_at`, and renders the slip PDF (`@react-pdf/renderer`, §0.3) into `pdf_file_id`. Payslips are **category R** — each teacher pulls their own slips (sync §5 teacher bucket), so the portal salary-slip screen reads offline; download via `GET /api/v1/exports/salary-slips/{payslipId}.pdf` (self, or admin). Payslip-id keying is the ruled contract — 03's earlier *voucher*-id keying is dead (a draft payslip exists before any voucher); 03 is amended to match in this change set (Open questions #2, resolved). Idempotency: `uq_salary_payslips_teacher_id_period` → `EXP_SALARY_PERIOD_DUPLICATE` on re-process. Monthly close warns (non-blocking) on `draft`/`approved` payslips left in the period.
- **Recurring scheduler** (`materialize-recurring-expenses` job, 09 §5.2: hourly gate → local 06:00): active templates where `last_generated_period` < current period and `day_of_month` reached → `auto_post ? insert voucher : create an in-app task notification` ("Electricity bill due — record amount"); advance the `last_generated_period` watermark **in the same transaction** (02 §7.3 — crash-safe, no duplicates). Fixed-amount items (rent, internet) auto-post; variable ones (electricity, gas) default `auto_post=false` so the real figure is typed in. Emits `expenses.recurring_voucher.generated` (09 §3.1).
- **Attachments:** Supabase Storage private bucket `expense-invoices/`, path `{instituteId}/{voucherId}/{uuid}.{ext}`; upload via short-lived signed upload URL from `POST /api/v1/uploads/expense-attachments` (Zod-validated mime/size ≤ 10 MB); reads via 60-second signed URLs. **Online-only** (sync spec §10 file uploads); offline vouchers show an "attach pending" badge and a follow-up task.
- **Monthly close** (`/expenses/close`, admin action): closes `finance_periods` for **both** fees and expenses (one close, one source of truth for "the books of July are done" — service in `src/server/services/finance-periods.ts`, shared by both modules' checks). Preconditions: fee invariants (§1.10), zero unapproved vouchers (missing `approved_at`), all recurring templates generated for the period. On success: write `monthly_finance_summaries` snapshot, mark period `closed`, emit `expenses.period.closed`, `revalidateTag('reports:{instituteId}:pl','max')`. Backdated vouchers/payments into a closed period are rejected online (`EXP_PERIOD_CLOSED` / `FEE_PERIOD_CLOSED`); sync-applied facts post to the open period (§1.12). Admin may **reopen** the latest closed period (audited) — earlier periods are immutable.

### 2.3 Permissions, offline, edge cases

ADR-5 row 8: admin C R U D A; receptionist C R (records vouchers, no approve/void/delete); teacher none. Voucher voiding mirrors payment voiding in effect (voucher number retained, VOID watermark) but is recorded via the **in-row void columns** (`voided_at`/`voided_by`/`void_reason`, 02 §7.2 — no voids table) and is online-only. Offline: voucher entry works (category F); categories are mirror-read-only; recurring templates, attachments and approvals online. Edge cases: duplicate offline voucher entry by two staff → no held-state (expenses lack an invoice natural key); mitigated by the admin approval review + a same-day same-amount same-category warning at approval. Template edited mid-month → affects the next generation only.

---

## 3. Module 10 — `announcements` (error prefix `ANN`)

### 3.1 Purpose & data

Targeted broadcast (in-app + SMS) with scheduling, expiry, approval, frozen recipient snapshots for audit, and read tracking for logged-in users. All SMS transport is delegated to `notifications` (09). Tables per **02 §8**:

```
announcements(id, institute_id, title, body text,
              status /*'draft'|'scheduled'|'published'|'expired'|'cancelled'*/,
              publish_at timestamptz NULL, expires_at timestamptz NULL,
              send_sms boolean, approved_by uuid NULL, …)                -- Category R (pull-only)
announcement_targets(id, announcement_id, target_type
              /*'all_students'|'class'|'section'|'batch'|'teachers'|'parents'*/,
              class_id NULL, section_id NULL, batch_id NULL, …)          -- symbolic, never materialized (02 §8)
announcement_reads(announcement_id, user_id, read_at, PRIMARY KEY(announcement_id, user_id))
              -- new; landed as a 02 amendment (Open questions #2, resolved)
```

There is deliberately **no recipients table here**: SMS fan-out resolves the audience once at publish into 09's `notifications` rows, which snapshot each phone and rendered body — *that* is the frozen record of who was contacted (02 §8, 09 §2.2).

### 3.2 Audience resolution (binding algorithm)

Targets are OR-unioned. Two consumers, two resolution times:

1. **In-app visibility — dynamic:** a predicate over targets evaluated at read time (and by the sync pull bucket "announcements targeted at them" — sync spec §5). A student admitted *after* send still sees an unexpired class announcement in staff/portal views. Students/parents have no login, so "in-app for students" means staff screens and the pull mirror.
2. **SMS fan-out — frozen:** at publish, 09's fan-out resolves targets **once** via its declarative audience specs (`recipients.ts`, 09 §3.1 — e.g. `{ kind: 'guardians_of_audience', classId?, sectionId?, batchId? }`). Student-flavored audiences (`all_students`, `class`, `section`, `batch`, `parents`) resolve to each active enrolled student's **primary guardian phone** (SMS-first market: the parent is the reachable endpoint); `teachers` resolves to active teachers' phones. Recipients are **deduplicated by phone** (two siblings in one class → one SMS to the shared guardian number). Empty resolution at approval time fails with `ANN_AUDIENCE_EMPTY`.

### 3.3 Lifecycle & flows

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> scheduled: approve/schedule (admin)
    scheduled --> published: dispatch-announcements job (publish_at due)
    scheduled --> cancelled: cancel (admin)
    published --> expired: expires_at passed (same job)
```

- Composer (`/announcements/new`): title/body (SMS body length counter, 160-char segment estimate), audience picker with **live recipient-count preview** (`previewAudience` Server Action returns count + 5 samples), `send_sms` toggle, `publish_at` (immediate = now), `expires_at`. Receptionists draft (`announcements:create`); only admin approves/schedules (`announcements:approve`, ADR-5 A). A draft awaiting approval stays `status='draft'` with an admin review task — 02 §8's enum has no separate pending state, and one is not needed.
- **Publisher job** `dispatch-announcements` (09 §5.2, every 5 minutes — accepted SLA; see Open questions #4): claims due rows via `UPDATE … SET status='published' WHERE status='scheduled' AND publish_at <= now() RETURNING` (safe for overlapping runs) and emits **one** `announcements.announcement.published` event (`dedupeKey: announcements.published:{announcementId}`) — audience resolution, per-recipient dedupe, batching and SMS/in-app/push hand-off all happen in 09's fan-out (§3.2). The same job flips past-`expires_at` rows to `expired`. Delivery/failed counts on the detail page come from 09's `notifications`/`notification_deliveries` tables joined by the event's entity ref.
- **Read tracking:** staff/teacher views upsert `announcement_reads` via a fire-and-forget Server Action; detail page shows read % for user audiences and SMS delivery % for parent audiences. Parent "reads" are proxied by provider delivery receipts (09's webhook), not real reads — the UI labels them "delivered", never "read".
- **Expiry:** read paths filter `expires_at > now()`; the publisher job's `expired` flip is cosmetic + pull-mirror hygiene.

**Permissions** (ADR-5 row 9): admin C R U D A; receptionist C R (draft + read, no approve/delete); teacher R. **Offline:** reading mirrored announcements works offline (category R pull); creation, approval, publishing are online-only (sync spec §10). **Edge cases:** editing after `published` is blocked (`ANN_ALREADY_SENT`) — corrections are a new announcement; cancel is possible only while `scheduled` — once the publisher claims the row, already-enqueued SMS cannot be recalled (surfaced honestly in UI); guardian phone changed after fan-out → 09's snapshot preserved (audit truth: what was actually dialed).

---

## 4. Module 11 — `question-bank` (error prefix `QBK`)

### 4.1 Purpose & data (all Category O — online-only, never mirrored)

Curated question inventory with taxonomy, three paper-creation modes (manual, random, AI), versioned/finalized papers with high-fidelity printing, answer keys, and leakage controls.

Tables per **02 §9.1–§9.2** (abridged):

```
topics(id, institute_id, subject_id, class_id uuid NULL, name, deleted_at, …)
questions(id, institute_id, subject_id, topic_id uuid NULL,
          question_type /*'mcq'|'short'|'long'|'true_false'*/, difficulty /*'easy'|'medium'|'hard'*/,
          body text /*sanitized Tiptap HTML*/, correct_boolean NULL /*true_false*/,
          model_answer text NULL /*short/long key*/, default_marks smallint,
          source /*'manual'|'ai'*/, created_by, …)
question_options(id, question_id, body, is_correct, sort_order, UNIQUE(question_id, sort_order), …)  -- MCQ
papers(id, institute_id, subject_id, class_id, title, generation /*'manual'|'random'|'ai'*/,
       generation_meta jsonb /*blueprint, seeds, AI prompt+model+tokens*/,
       total_marks smallint, duration_minutes, status /*'draft'|'finalized'|'archived'*/,
       pdf_file_id uuid NULL, answer_key_file_id uuid NULL, …)
paper_questions(id, paper_id, question_id, section_label, sort_order, marks_override smallint NULL,
                UNIQUE(paper_id, question_id))
```

Additive columns this module needs — landed as 02 amendments (Open questions #2, resolved): `questions.status` (`'draft'|'active'|'retired'` — the human-review gate for AI output), `questions.last_used_at` (recency exclusion for random generation), `questions.locale` (`'en'|'ur'`; 02 open question 7), `papers.restricted_until date` (leakage control).

Rich text is sanitized HTML in `body` (Tiptap editor + `sanitize-html` server-side, Zod-refined) with KaTeX for math; `locale='ur'` renders RTL with Noto Nastaliq — shaping quality guarded by 03 §9.2's CI golden test (§0.3; papers move to the Chromium escape hatch only if it fails). Marks are whole integers per 02 §9.5 — see §6.2.

### 4.2 Paper creation

- **Manual builder** (`/question-bank/papers/new?mode=manual`): filter the bank (subject, class, topic, type, difficulty, text search via `pg_trgm`), drag into named sections, per-question marks (`marks_override`), running total vs. target, duplicate guard (unique constraint), live A4 preview.
- **Random generation — constraint solver (decision).** Blueprint (Zod schema in `features/question-bank/schemas.ts`, stored in `generation_meta`): per section `{ label, questionType, count, marksEach, difficultyMix: {easy,medium,hard} counts, topicQuotas: [{topicId, min, max}] }`, plus `excludeUsedWithinDays` (default 180, via `last_used_at` and prior `paper_questions` for the same class) and `seed`. Algorithm — **feasibility-checked stratified random sampling with bounded backtracking**, in `src/server/services/question-bank/paper-generator.ts`: (1) partition the eligible pool into (type × difficulty) buckets and fail fast if any bucket count < required, returning `QBK_POOL_INSUFFICIENT` with per-bucket shortfalls in `error.details`; (2) sample without replacement using a seeded PRNG (`mulberry32` in `src/lib/rng.ts` — deterministic re-runs, no dependency), weighting inversely by prior use (count of `paper_questions` references; least-used preferred); (3) repair topic quota violations by swap; (4) backtrack ≤ 50 attempts, else report the binding constraint. **Rejected:** ILP/CP solver dependency (`javascript-lp-solver`) — the constraint set (counts, one distribution, per-topic min/max) is trivially satisfiable by stratified sampling at bank sizes of 10²–10⁴; an optimizer adds a dependency and opaque failures for zero product value.
- **AI generation:** the builder's third tab calls the `generateQuestions` Server Action → `src/server/services/ai/` per **10-ai.md** (provider, prompting, cost controls, safety live there). Contract owned here: AI output is Zod-parsed into the `questions` shape, lands as `source='ai', status='draft'`, and **must pass human review** (teacher/admin edits + activates) before it can enter any paper or the active pool. AI failures never block manual/random paths.
- **Variants:** finalized papers can mint variant renders A/B/… — a deterministic per-variant seed (recorded in `generation_meta`) shuffles question order within sections and MCQ option order; each variant's paper + answer-key PDFs are stored as separate `files`. Variants are render artifacts of one paper, not separate rows — the question set is identical.

### 4.3 Versioning, printing, answer keys, leakage

- **Finalize** freezes the paper — 02 §9.2's rule: papers snapshot nothing; **the rendered PDF is the frozen artifact**. Finalizing renders the paper + answer key into Storage (`files` rows → `pdf_file_id`, `answer_key_file_id`; path `papers/{instituteId}/{paperId}[-{variant}].pdf`, private bucket) and sets `status='finalized'`; later bank edits to a question never alter issued PDFs. Corrections after finalize: the paper is **archived** (`status='archived'`) and a corrected copy is saved as a new paper — old artifacts remain reprintable byte-identically. Draft papers cannot be attached to tests or printed (`QBK_PAPER_NOT_FINALIZED`).
- **Print/PDF:** `GET /api/v1/exports/papers/{paperId}.pdf?answerKey=0|1&variant=` (03 §10.2) streams the stored artifact — institute header, test metadata, sections (Objective/Short/Long), MCQ options inline, answer space ruling for subjective sections, RTL layout for `ur`; rendered at finalize by `@react-pdf/renderer` (§0.3). The **answer key** is a separate artifact (`answerKey=1`), never embedded in the student-facing document.
- **Leakage protection (required edge case):** (a) category O — paper content never exists in any device mirror; (b) RBAC: teachers see only their assigned subjects' bank/papers (`teacher_assignments`, data-driven scope per ADR-5); (c) a paper linked to a scheduled test gets `restricted_until = test_date` (flagged 02 amendment column) — until then only the owning teacher + admin can open/print it (`QBK_PAPER_RESTRICTED` for others); (d) every open/download is audit-logged (`question-bank.paper.printed`, actor + variant) and served via 60-second signed URLs — per-download traceability lives in the audit log; (e) each PDF carries a footer watermark "Finalized by {name} · {timestamp} · {variant}" baked at render; (f) answer-key downloads are separately audited. **Rejected:** DRM/no-download schemes — papers must be photocopied physically; traceability, not prevention, is the achievable goal.

**Permissions** (ADR-5 row 10): admin C R U D; teacher C R U D scoped to own subjects; receptionist none. **Offline:** none (category O); the builder shows a plain offline banner. **Screens:** `/question-bank` (bank browse), `/question-bank/topics`, `/question-bank/papers`, `/question-bank/papers/new`, `/question-bank/papers/[paperId]`.

---

## 5. Module 12 — `test-sessions` (error prefix `TST`)

### 5.1 Purpose & data

The scheduling spine of assessment: a **session** (monthly/mid-term/final/custom) spans a date range within an academic session and binds a grading scheme; **tests** are its atoms — one per (subject, class, section, batch) with teacher, date, and total marks. Tables per **02 §9.3–§9.4** (abridged):

```
grading_schemes(id, institute_id, name, is_default boolean, deleted_at, …)
grading_scheme_bands(id, grading_scheme_id, min_percent_bp int, max_percent_bp int,
                     grade text /*'A+','A',…*/, remarks text NULL, …)
-- service validation: bands non-overlapping, contiguous, covering [0,10000] → TST_GRADE_BANDS_INVALID
test_sessions(id, institute_id, academic_session_id, name,
              session_type /*'monthly'|'mid_term'|'final'|'custom'*/, grading_scheme_id,
              start_date, end_date,
              status /*'draft'|'scheduled'|'ongoing'|'completed'|'published'*/,
              published_by uuid NULL, published_at timestamptz NULL, …)       -- Category R
tests(id, institute_id, test_session_id, test_no /*number_sequences kind 'test'*/,
      subject_id, class_id, section_id uuid NULL /*NULL = all sections*/, batch_id,
      teacher_id uuid NULL, paper_id uuid NULL /*finalized papers only*/,
      test_date date, duration_minutes, total_marks smallint /*CHK > 0*/,
      passing_marks smallint NULL, …)                                          -- Category R
-- uq_tests_session_subject_group UNIQUE (test_session_id, subject_id, class_id, section_id, batch_id)
```

Sessions/tests are **Category R**: pulled to teacher/receptionist mirrors (the sync spec's teacher bucket includes "tests… for assigned groups") but **created and edited online only** — only F/M/S categories accept offline writes, and test scheduling is a coordination act that gains nothing offline. Teachers *enter marks* offline (module 13); they *create tests* online.

### 5.2 Flows

- **Create session** (`/test-sessions/new`, wizard): type, name (defaults "August Monthly Test"), academic session (defaults current), date range, grading scheme (default flagged one).
- **Session detail** (`/test-sessions/[id]`): a matrix — rows = class-section-batch groups, columns = subjects; each cell creates/edits a test. Teacher defaults from `teacher_assignments` for that (class, section, batch, subject); date/duration/total-marks; optional finalized paper attach (finalized papers are immutable, §4.3 — nothing to pin). Bulk actions: "Issue exam fee" (→ fees §1.5), "Notify teachers" (in-app via 09). Two tests for the same class-section on the same date raise a **non-blocking** `TST_DATE_CONFLICT` warning (institutes legitimately run back-to-back papers; block would be wrong, silence would be worse).
- **Status progression:** per-test states are **derived at read time, never stored** (02 §9.4's `tests` carries no status column): `scheduled → conducted` when `test_date` passes, `→ marks entered` when the grid is saved complete. Publication is **session-level** — module 13's `publishResults` sets `test_sessions.status='published'` + `published_by`/`published_at`.
- **Grading scheme binding:** percentage→grade resolution always goes through the session's scheme; at publish, the resolved grades are frozen into each `report_cards.snapshot` (02 §9.6) — later scheme edits affect future publishes only (edge case: re-grading published results by editing a shared scheme is silently retroactive; the snapshot forbids it).

**Permissions** (ADR-5 row 11): admin C R U D A (A = approve/publish, exercised in module 13); teacher C R U on **own** tests (may create a custom class test within an open custom session; scoping via `teacher_assignments`); receptionist R. **Offline:** read-only mirror (upcoming tests visible in portal offline); all writes online. **Edge cases:** deleting a test with existing mark entries is blocked (`TST_HAS_MARKS`; soft-delete only when empty); changing `total_marks` after entries exist triggers re-validation of all entries (violations listed, change blocked until resolved); teacher reassignment mid-session keeps prior entries (`entered_by` preserved) and shifts scope to the new teacher on next pull (`sync_scope_versions` bump per sync spec §3.2).

---

## 6. Module 13 — `marks` (error prefix `MRK`)

### 6.1 Purpose

Fast, offline-capable marks capture by teachers; deterministic grading/rank computation; admin-gated publication; report cards and durable result history.

### 6.2 Data & the marks-scale decision

Tables per **02 §9.5–§9.6** (abridged):

```
mark_entries(id /*client UUIDv7*/, institute_id, test_id,
             test_session_id, subject_id,      -- DENORMALIZED from the test row (02 §14.6): the sync natural key
             student_id, obtained_marks smallint NULL /*whole marks; NULL when absent*/,
             is_absent boolean, remarks text NULL, entered_by uuid, …)     -- Category S
-- uq_mark_entries_test_session_id_student_id_subject_id — exactly the sync-decision §6 merge key
--   and the compound index the Dexie mirror declares (05 §2.2)
-- CHK chk_mark_entries_absent: is_absent = (obtained_marks IS NULL)

report_cards(id, institute_id, test_session_id, student_id, enrollment_id,
             total_obtained, total_maximum, percent_bp, grade,
             rank_in_section smallint NULL, remarks text NULL,
             snapshot jsonb /*frozen per-subject lines + class-wide rank/cohorts at publish*/,
             published_at NULL, pdf_file_id NULL, …)                       -- Category O (02 §9.6)
-- uq_report_cards_test_session_id_student_id
```

**Whole-integer marks (decision, identical to 02 §9.5):** marks are whole `smallint` — no `NUMERIC`/Decimal anywhere in the schema, the same discipline as paisa (ADR-7): lossless JS ↔ IndexedDB ↔ JSON sync round-trips and exact sums. 02's open question 2 asks the owner to confirm whole marks for v1; if half-marks ever become a requirement, the agreed evolution is an integer centi-marks column (×100, mirroring paisa) via an expand migration — never `NUMERIC` (Prisma Decimal doesn't round-trip IndexedDB/JSON cleanly). Percentages are basis points (`percent_bp`, half-up at derivation).

### 6.3 Marks entry grid (offline-first)

`/marks/[testId]` (and the same component in the portal): rows = enrolled students of the test's (class, section, batch) from the local mirror; columns = obtained, absent toggle, remark. Keyboard-first (Enter advances, `A` toggles absent), autosaved per cell to Dexie, works fully offline. Validation (Zod, client + server): `0 ≤ obtained_marks ≤ tests.total_marks` (`MRK_MARKS_EXCEED_MAX` — service/rebase-validated per 02 §9.5, cross-table CHECKs being impossible), absent ⇒ obtained NULL (DB CHK); entry before `test_date` blocked (`MRK_TEST_NOT_CONDUCTED`). Saves enqueue the sync spec's `marks.enterMarks` mutation (category S): server upserts on the `(test_session_id, student_id, subject_id)` natural key with **per-cell HLC LWW**, losers to `sync_conflicts` — two teachers or a teacher+admin editing offline converge per student, never per sheet. `entered_by` is scoped: teachers only for own tests (`teacher_assignments`); admin has `marks:update` anywhere.

**Absent/exemption semantics (binding):** *absent* → `is_absent=true`, subject percentage NULL, shown "ABS", ranked below all present students (rank NULL), **counts 0 obtained against full max in session aggregates** (standard gazette practice). Exemption is **not a per-entry state** — a student not enrolled in the subject (`student_subjects`, 02 §4.5) gets no entry and is excluded from both obtained and max in aggregates and from cohort statistics.

### 6.4 Grading, rank/position (decision), publication

```mermaid
stateDiagram-v2
    scheduled --> conducted: test_date passed (derived)
    conducted --> marks_entered: grid complete (derived)
    marks_entered --> published: publishResults (admin, marks:approve, session-level)
    published --> marks_entered: correction ("under correction", derived)
    marks_entered --> published: republish (snapshot regenerated, audited)
```

- **When computed:** grades/percentages are computed on the fly for the teacher's in-grid preview, but **ranks are computed only at publish** — rank over a half-entered cohort is misinformation. `publishResults(sessionId)` (admin, `marks:approve` per ADR-5 A; 03 §10.2) requires every enrolled student of every test to have an entry or be marked absent (`MRK_INCOMPLETE_ENTRY`, details list gaps), then snapshots `report_cards` rows and sets the session `published` (`published_by`/`published_at`, 02 §9.4) in one transaction.
- **Rank scope:** `rank_in_section` (within class-section-batch) is the stored column (02 §9.6); class-wide rank (across all sections of the class in the batch) and both cohort sizes ("3rd of 42") are frozen inside `snapshot`. Report cards show both; gazettes use class rank.
- **Tie-breaking (decision):** **standard competition ranking (1224)** on `percent_bp`: equal scores share a rank, the next rank skips. No artificial tie-breaker (rejected: breaking ties by a designated subject — unexplainable and culturally contested; two students with 91.30% are both 2nd). Display ordering among ties is alphabetical for stability.
- **Session aggregate:** per student, `total_obtained / total_maximum` over all tests of the session for subjects the student is enrolled in (absent = 0/max; unenrolled subjects excluded, §6.3); grade resolved through the session's scheme and frozen in `snapshot` (§5.2); `remarks` editable by the class teacher (`marks:update` own) until publish, admin after.
- **Publication side effects:** emit `marks.result.published` (09 §3.1 — guardian SMS via template `marks.result_published`, per-session toggle; teacher in-app); `revalidateTag('marks:{instituteId}:results:{sessionId}','max')`.

### 6.5 Report card & result history

- **Report card PDF** (`@react-pdf/renderer`, §0.3): institute header, student identity block, session name, per-subject table (max, obtained, %, grade, section rank), totals + overall grade + both ranks, attendance % for the session's date range (read from attendance aggregates), teacher remark, signature lines. Single student: `GET /api/v1/exports/report-cards/{studentId}.pdf?sessionId=`; batch: `GET /api/v1/exports/report-cards.pdf?sessionId=&classId=&sectionId=` streams one PDF, one page per student, ordered by rank (paths per 03 §10.2). Online-only (category O).
- **Result history:** `report_cards` rows are never deleted; `/marks/history/[studentId]` lists all sessions with percentage/grade/rank trend chart; report cards reprint from the frozen `snapshot` (regenerated only by an explicit, audited re-publish — 02 §14.7).

### 6.6 Permissions, offline, edge cases

ADR-5 row 12: admin R U A (publish; correct any entry; no create — entries originate from teachers/grid); teacher C R U own tests; receptionist R. **Offline:** entry grid fully offline (category S); publication, report cards, history online-only. **Edge cases:**

- **Mark correction after publication (required case):** any entry edit on a `published` session (teacher or admin) puts it "under correction" — a **derived** flag (an entry's HLC/`updated_at` newer than `published_at`; no stored stale column). The published snapshot remains visible **with a "results under correction" banner** (never silently changed — a parent may hold a printed card from the earlier publish). Republish recomputes the whole session cohort (a correction moves *other* students' ranks), regenerates the `report_cards` snapshots, audit-logs before/after images (the prior snapshot survives in `audit_logs.before`), and offers — never auto-sends — a corrected-result SMS.
- **Offline correction racing publication:** a teacher's offline edit syncing after admin published → normal S-category apply, then the same derived under-correction flag raises; the admin review queue shows it.
- **Student transferred sections mid-session:** entries follow the test rows they were written against; session aggregate uses the student's enrollment at publish time; cohort membership = enrollment at publish (documented in the report card footer when it happened).

---

## 7. Module 15 — `reports` (error prefix `RPT`)

### 7.1 Purpose & architecture

Read-only cross-module reporting with PDF/XLSX/CSV export. **Everything here is online-only** (sync spec §10; dashboards degrade to mirror figures — that is module 9's concern, not this one).

**Generation strategy (decision):** default is **live indexed queries** — an institute's data volume (10³–10⁵ rows per table) makes live aggregation cheap and always-correct; the only materialization is `monthly_finance_summaries` written at monthly close (§2.2), because closed months are immutable and P&L/trend reads should not rescan a year of vouchers. Semi-static aggregates additionally sit behind `'use cache'` + `cacheLife('hours')` + module tags (§0.2). **Rejected:** a generic materialized-view/aggregation-pipeline layer (a second schema to migrate — the same trap the sync decision rejected in proposal B) and OLAP sidecars (absurd at this scale).

**Export pipeline:** `GET /api/v1/exports/[reportKey]` Route Handlers; Zod-parsed query params; DAL-authorized (permission per row below + tenant scope); streaming responses (`exceljs` WorkbookWriter / hand-rolled RFC-4180 CSV stream / `@react-pdf/renderer` `renderToStream` — §0.3, 03 §9.2); `@upstash/ratelimit` 10 exports/min/user; every export audit-logged (`reports.export.generated`, report key + params). Row caps per report (e.g. 50k) return `RPT_RANGE_TOO_LARGE` asking for a narrower range. UI: `/reports` catalog grid → `/reports/[reportKey]` parameter form + HTML preview (first 100 rows) + export buttons.

### 7.2 Report catalog (complete v1 list)

Strategy: **L** = live query · **C** = live + `'use cache'`/`cacheLife('hours')` · **S** = snapshot (`monthly_finance_summaries` / results snapshots).

| Report key | Name | Inputs | Sources | Formats | Strategy | Min. permission |
|---|---|---|---|---|---|---|
| `students-roster` | Student report / roster | class, section, batch, status | `students`, `enrollments`, `guardians` | XLSX CSV PDF | L | `students:read` |
| `admissions` | Admission report | date range | `students(admission_date)`, admission `fee_invoices` | XLSX CSV PDF | L | `students:read` |
| `attendance-register` | Monthly attendance register (grid) | class-section, month | `attendance_sheets/entries` | PDF XLSX | L | `attendance:read` |
| `attendance-summary` | Attendance summary | range, class/section filters | attendance aggregates | XLSX CSV PDF | C | `attendance:read` |
| `teacher-attendance` | Teacher attendance report | month | teacher sheets/entries | XLSX PDF | L | `teachers:read` |
| `fee-collection-daily` | Daily collection register | date, cashier | `fee_payments` + `payment_allocations` | PDF XLSX CSV | L | `fees:read` |
| `fee-collection-monthly` | Monthly fee/collection report | period | payments, invoices; closed months from summaries | XLSX PDF | S/L | `fees:read` |
| `fee-outstanding` | Pending fees | as-of, class filters | `fee_invoices` balances | XLSX CSV PDF | L | `fees:read` |
| `defaulters-aging` | Defaulters (aging buckets) | filters (§1.9) | invoice balances, `fee_follow_ups` | XLSX CSV PDF | L | `fees:read` |
| `student-ledger` | Student ledger | student, range | §1.8 union | PDF CSV | L | `fees:read` |
| `expense-by-category` | Expense report by category | period(s) | `expense_vouchers`; closed → summaries | PDF XLSX | S/L | `expenses:read` |
| `expense-register` | Expense voucher register | range, category | `expense_vouchers` (+ voids) | XLSX CSV | L | `expenses:read` |
| `salary-register` | Teacher salary register | period | `salary_payslips` + linked vouchers + `teachers` | XLSX PDF | L | `teachers:read` + `expenses:read` |
| `revenue-trend` | Revenue report (12-month) | end period | `monthly_finance_summaries` + open month live | PDF XLSX | S | `reports:read` |
| `profit-loss` | Profit & loss | period range | `monthly_finance_summaries` (+ live open month, flagged "provisional") | PDF XLSX | S | `reports:read` |
| `test-results` | Test result sheet | test | `mark_entries` + `tests` (live) | PDF XLSX | L | `marks:read` |
| `session-gazette` | Session results (class gazette) | session, class | `report_cards` | PDF XLSX | L | `marks:read` |
| `top-students` | Top students | session/range, N | `report_cards` ranks | PDF XLSX | L | `marks:read` |
| `report-cards` | Report cards (batch) | session, class-section | §6.5 | PDF | L | `marks:read` |

**Role access** (ADR-5 row 13): admin — all; receptionist — fees/admissions rows only (`fee-*`, `defaulters-aging`, `student-ledger`, `admissions`, `students-roster`); teacher — own-scope attendance and marks reports (DAL filters by `teacher_assignments`; the parameter form only offers assigned groups). Report access is enforced per-row by the listed permission **and** the `reports:read` gate, both checked in the export handler's DAL call (Route Handlers are publicly reachable URLs).

---

## 8. Cross-module event summary

Event names below are identical to 09 §3.1's catalog; rows marked * are additions this document lands into that catalog in this change set (Open questions #2, resolved).

| Event (ADR-4 format) | Emitted by | Consumed by |
|---|---|---|
| `fees.invoice.generated` | dues job, one-off issuance | notifications (admin digest, 09 §3.1), dashboard tags |
| `fees.payment.recorded` / `fees.payment.held` / `fees.payment.voided` | payment service (online + sync apply) | notifications (receipt SMS, admin tasks — 09 §3.1), dashboard, audit |
| `fees.reminder.triggered` (`payload.stage`) | fee-reminders job | notifications (09) — guardian SMS, templates `fees.reminder.<stage>` |
| `expenses.recurring_voucher.generated` | materialize-recurring-expenses job | notifications (admin in-app, 09 §3.1) |
| `expenses.period.closed` * | monthly close action | dashboard, reports tags |
| `announcements.announcement.published` | dispatch-announcements job / action | notifications fan-out (09 §3.1) |
| `question-bank.paper.finalized` / `question-bank.paper.printed` * | paper service | audit surface |
| `test-sessions.test.scheduled` * | session service | notifications (teacher in-app) |
| `marks.result.published` | publish service | notifications (guardian SMS + teacher in-app, 09 §3.1), portal |
| `reports.export.generated` * | export handlers | audit surface |

All events are emitted via 09's `emitEvent(tx, …)` **inside the owning transaction** (transactional outbox, 09 §3); post-commit, Server Actions and the sync push handler nudge the dispatcher via `after()` per the Next 16 brief and sync spec §5 — correctness rests on 09's minutely sweep, never on the nudge.

---

## Open questions

1. **Provisional voucher prefix.** This doc applies the sync spec §6 receipt mechanism to expense `voucher_no` (local counter + `PRV-…` reference). The sync spec should ratify the exact prefix (proposal: `PRV-V-{deviceCode}-{seq}` to keep receipt and voucher provisional books visually distinct) since it exclusively owns provisional formats (ADR-3).
2. **Cross-doc amendments — RESOLVED (arbitrated; landed in this same change set per 00's amendment process).** The lead architect accepted these expand-only amendments, with the specs remaining in the requesting sections here: **02** — new tables `finance_periods` [R], `late_fee_applications` [O], `fee_follow_ups` [O], `monthly_finance_summaries` [O], `announcement_reads` [O] (specs: §0.4, §1.2, §2.1, §3.1); additive columns `expense_vouchers.approved_by/approved_at`, `recurring_expense_templates.auto_post`, `questions.status/last_used_at/locale`, `papers.restricted_until`, `institute_settings.proration` + `institute_settings.fee_reminder_stages` (the latter already referenced by 09 §5.2); "Fee refunds" added to the seeded expense categories; sync spec §4/§5 one-liners for the R additions (`finance_periods` in the receptionist/admin buckets). **09** — `apply-late-fees` and `monthly-close` sit in 09 §5.2's normative cron catalog (Vercel Cron ticks per the D7 hybrid, §0.1), and the * events in §8 land in its event catalog. **03** — the salary-slip export is keyed by **payslip id** (`GET /api/v1/exports/salary-slips/{payslipId}`, §2.2 ruling: a draft payslip exists before any voucher); voucher-id keying is dead.
3. **Proration default.** `'none'` (full first month) chosen as market default; confirm with the owner whether half-month proration should instead be the shipped default.
4. **Announcement publish SLA.** The `dispatch-announcements` job's 5-minute cadence (09 §5.2) means a scheduled announcement can send up to 5 minutes late. If minute-accurate sending matters, move to a one-off QStash scheduled message per announcement (delivery work → `POST /api/v1/jobs/…` per 09 §5's hybrid split) — same service logic, no schema change.
5. **Session-aggregate absent policy.** "Absent = 0 against full max" is the common gazette rule but some institutes exclude absentees from aggregates; consider an `institute_settings` toggle if a second institute disagrees.
6. **Receipt "amount in words" language.** English assumed; confirm whether Urdu amount-in-words is required on printed receipts (affects the print-CSS template only).
7. **P&L accounting basis.** P&L treats collections (cash basis) as revenue, not billed dues (accrual). This matches how academy owners think, but the report should state its basis; confirm no accrual view is needed in v1 (billed vs. collected both appear in `monthly_finance_summaries` regardless).
