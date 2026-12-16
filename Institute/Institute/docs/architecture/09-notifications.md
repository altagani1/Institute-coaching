# 09 — Notifications & Scheduling Architecture

**Status:** Accepted · **Date:** 2026-07-26 · **Module key:** `notifications` · **Error prefix:** `NTF_` · **Depends on:** 00-foundations (all ADRs), 01-overview (D7: Vercel Cron ticks + QStash delivery queue), sync-decision.md (outbox/replay ownership), students, teachers.

Scope: the central notification engine (in-app, SMS, Web Push), the transactional-outbox event pipeline, all scheduled jobs (the platform cron catalog lives here, even for jobs owned by other modules), retry/poison policy, delivery tracking, and SMS cost governance. Announcements (`announcements` module) and fee reminders (`fees` module) *produce* events; this module owns everything from the event onward.

Per sync-decision §4, everything in this document is category **O — online-only**: notification rows, SMS logs, and templates never enter the Dexie mirror. Section 10 defines how offline-originated business changes still produce notifications.

---

## 1. Placement in the codebase

```
src/features/notifications/
├── components/                  # bell, inbox list, delivery-log table, template editor
├── actions.ts                   # markRead, markAllRead, retryNotification, upsertTemplate,
│                                #   setPreference, resendReceiptSms  (Server Actions, own authz)
├── queries.ts                   # RSC reads → src/server/dal
├── schemas.ts                   # Zod: template bodies, per-template param schemas, preference input
├── permissions.ts               # notifications:create|read|update|delete
├── rules.ts                     # EVENT → fan-out rules map (event_type → templates/audiences/channels)
└── templates/defaults.ts        # system default templates (en + ur), keyed catalog

src/server/services/notifications/
├── outbox.ts                    # emitEvent(tx, event) — the ONLY writer of outbox_events
├── dispatcher.ts                # drainOutbox(), fan-out + channel hand-off
├── recipients.ts                # audience spec → concrete recipients (users/guardians)
├── render.ts                    # template + params → {title, body}, placeholder whitelist
└── channels/
    ├── in-app.ts                # insert-only; "delivery" is the DB row itself
    ├── push.ts                  # web-push (VAPID), subscription pruning
    └── sms/
        ├── provider.ts          # SmsProviderAdapter interface + registry
        ├── eocean.ts            # Pakistani branded-SMS gateway adapter (default)
        └── twilio.ts            # Twilio adapter (fallback / non-PK / dev)

src/server/jobs/                 # one file per cron catalog entry (§5.2); jobs delegate
                                 #   to the owning module's service (fees, expenses, …)
src/app/api/v1/cron/<job>/route.ts        # Vercel Cron ticks — GET, CRON_SECRET bearer (§5)
src/app/api/v1/jobs/<job>/route.ts        # QStash-delivered work — POST, Upstash-Signature
src/app/api/v1/webhooks/sms/[provider]/route.ts   # delivery receipts (DLRs)
src/app/api/v1/push-subscriptions/route.ts        # POST subscribe / DELETE unsubscribe
src/app/api/v1/notifications/route.ts             # GET — bell poll (React Query)
```

Error codes (illustrative, ADR-4 format): `NTF_TEMPLATE_NOT_FOUND`, `NTF_RENDER_FAILED`, `NTF_QUOTA_EXCEEDED`, `NTF_BALANCE_EXHAUSTED`, `NTF_OPTED_OUT`, `NTF_PROVIDER_UNAVAILABLE` (retryable), `NTF_INVALID_RECIPIENT` (terminal), `NTF_SUBSCRIPTION_GONE`, `NTF_EVENT_DEAD_LETTERED`.

---

## 2. Domain model

All tables follow ADR-4 (snake_case plural via `@@map`), ADR-3 (UUIDv7 PKs), ADR-6 (timestamps, `created_by`/`updated_by`), ADR-2 (`institute_id uuid NOT NULL`, RLS). Prisma models: `OutboxEvent`, `Notification`, `NotificationDelivery`, `NotificationTemplate`, `NotificationPreference`, `PushSubscription`, `InstituteSmsSettings`, `SmsUsageCounter`, `JobRun`. Schema file: `prisma/schema/notifications.prisma`; these definitions are canonical for the notifications section of 02-database. None of these tables carries sync columns (`row_version`, `hlc`) — they are never pulled.

### 2.1 Enums

| Postgres enum | Values |
|---|---|
| `notification_channel` | `in_app`, `sms`, `push` |
| `notification_status` | `queued`, `sending`, `sent`, `delivered`, `failed`, `skipped`, `dead` |
| `outbox_status` | `pending`, `processing`, `processed`, `dead` |
| `delivery_status` | `queued`, `sent`, `delivered`, `failed` |
| `recipient_kind` | `user`, `guardian` |

`skipped` carries a `skipped_reason` (`opt_out`, `quota`, `balance`, `quiet_hours`, `expired`) — skips are first-class outcomes, visible in the admin log, never silent drops.

### 2.2 Tables

```
outbox_events (            -- the transactional outbox (§3). Server-side; distinct from
  id uuid PK,              --   the CLIENT Dexie `outbox` owned by the sync spec.
  institute_id uuid NOT NULL,
  event_type text NOT NULL,            -- ADR-4 event names: fees.payment.recorded …
  entity_type text NOT NULL, entity_id uuid NOT NULL,
  payload jsonb NOT NULL,              -- Zod-validated per event_type at emit time
  dedupe_key text NOT NULL,            -- uq_outbox_events_institute_id_dedupe_key
  status outbox_status NOT NULL DEFAULT 'pending',
  attempts int NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text NULL, occurred_at timestamptz NOT NULL, processed_at timestamptz NULL,
  created_at/updated_at/created_by/updated_by)

notifications (            -- one row per (event × recipient × channel); rendered snapshot
  id uuid PK, institute_id uuid NOT NULL,
  event_id uuid NULL REFERENCES outbox_events(id),
  channel notification_channel NOT NULL,
  template_key text NOT NULL, locale text NOT NULL DEFAULT 'en',
  recipient_kind recipient_kind NOT NULL, recipient_id uuid NOT NULL,
  recipient_user_id uuid NULL,         -- set when kind = 'user' (in_app/push target)
  phone_e164 text NULL,                -- SMS: phone SNAPSHOT taken at fan-out
  title text NULL, body text NOT NULL, -- rendered at fan-out; immutable evidence
  data jsonb NULL,                     -- deep-link URL, entity refs for the client
  dedupe_key text NOT NULL,            -- uq_notifications_institute_id_dedupe_key
  status notification_status NOT NULL DEFAULT 'queued', skipped_reason text NULL,
  scheduled_for timestamptz NULL, expires_at timestamptz NULL,
  sent_at/delivered_at/failed_at/read_at timestamptz NULL,
  attempts int NOT NULL DEFAULT 0, last_error_code text NULL,
  sms_segments int NULL, cost_paisa bigint NULL,   -- ADR-7: integer paisa
  created_at/updated_at/…, version int)

notification_deliveries (  -- one row per physical attempt; append-only
  id uuid PK, institute_id uuid NOT NULL,
  notification_id uuid NOT NULL, attempt_no int NOT NULL,   -- uq_(notification_id, attempt_no)
  provider text NOT NULL,              -- 'eocean' | 'twilio' | 'webpush' | 'in_app'
  provider_message_id text NULL,       -- idx_notification_deliveries_institute_id_provider_message_id
  status delivery_status NOT NULL, error_code text NULL, error_message text NULL,
  segments int NULL, cost_paisa bigint NULL,
  requested_at timestamptz NOT NULL, completed_at timestamptz NULL, created_at …)

notification_templates (   -- per-institute OVERRIDES; system defaults live in code
  id uuid PK, institute_id uuid NOT NULL,
  template_key text NOT NULL, channel notification_channel NOT NULL,
  locale text NOT NULL,                -- 'en' | 'ur'
  title text NULL, body text NOT NULL, -- {{placeholder}} syntax, whitelist per key
  is_active boolean NOT NULL DEFAULT true, deleted_at timestamptz NULL,
  …timestamps, version)
  -- uq_notification_templates_institute_id_template_key_channel_locale WHERE deleted_at IS NULL

notification_preferences ( -- opt-out / mute; absence of a row = default-on
  id uuid PK, institute_id uuid NOT NULL,
  recipient_kind recipient_kind NOT NULL, recipient_id uuid NOT NULL,
  channel notification_channel NOT NULL,
  category text NOT NULL DEFAULT 'all',  -- 'all' | 'fees' | 'announcements' | 'results' | …
  opted_out boolean NOT NULL DEFAULT false, muted_until timestamptz NULL,
  …timestamps)
  -- uq_notification_preferences_institute_id_recipient_kind_recipient_id_channel_category

push_subscriptions (
  id uuid PK, institute_id uuid NOT NULL, user_id uuid NOT NULL,
  endpoint text NOT NULL,              -- uq_push_subscriptions_endpoint (globally unique by spec)
  p256dh text NOT NULL, auth text NOT NULL,
  user_agent text NULL, device_id uuid NULL,   -- optional link to sync_devices
  last_success_at timestamptz NULL, expired_at timestamptz NULL, …timestamps)
  -- idx_push_subscriptions_institute_id_user_id

institute_sms_settings (   -- one row per institute
  institute_id uuid PK,
  provider text NOT NULL DEFAULT 'eocean', sender_id text NULL,  -- PTA-registered mask
  default_locale text NOT NULL DEFAULT 'en',
  monthly_quota_segments int NOT NULL DEFAULT 3000, daily_cap_segments int NOT NULL DEFAULT 500,
  balance_paisa bigint NOT NULL DEFAULT 0, rate_paisa_per_segment bigint NOT NULL,
  low_balance_threshold_paisa bigint NOT NULL DEFAULT 50000,
  quiet_hours_start smallint NOT NULL DEFAULT 21, quiet_hours_end smallint NOT NULL DEFAULT 8,
  credentials_encrypted bytea NULL,    -- per-institute gateway account (optional; else platform env)
  …timestamps, version)

sms_usage_counters (       -- cheap quota checks without aggregating deliveries
  institute_id uuid NOT NULL, month char(7) NOT NULL,   -- 'YYYY-MM' in institute tz
  segments_sent int NOT NULL DEFAULT 0, cost_paisa bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (institute_id, month))   -- updated in the same tx as the delivery row

job_runs (                 -- PLATFORM table (institute_id nullable): run ledger + hourly-gate lock
  id uuid PK, job_key text NOT NULL, institute_id uuid NULL,
  period_key text NOT NULL,            -- e.g. '2026-08' dues, '2026-07-26' digest
  status text NOT NULL,                -- running | succeeded | failed
  started_at/finished_at timestamptz, stats jsonb NULL, error text NULL)
  -- uq_job_runs_job_key_institute_id_period_key
```

**Index note (compliance with ADR-2).** All tenant-scoped access paths lead with `institute_id`. The two cross-tenant drain queries use **single-column partial indexes**, which do not violate the composite-index rule: `idx_outbox_events_pending ON outbox_events (next_attempt_at) WHERE status = 'pending'` and `idx_notifications_due ON notifications (scheduled_for) WHERE status = 'queued'`. The bell query uses `idx_notifications_institute_id_recipient_user_id_created_at … WHERE channel = 'in_app'`.

**RLS.** These are tenant tables with standard `app.institute_id` policies. Job runners are the one non-interactive caller: policies on the notification/outbox/job tables additionally honor `SET LOCAL app.role = 'platform_job'` (the same layered pattern ADR-2 established for `super_admin` on platform tables). The dispatcher uses the platform-job context only for the drain `SELECT`; each event is then *processed inside its institute's tenant context* so every downstream write and audit row is tenant-scoped.

**Recipient model.** Guardians are not login users — they exist only as SMS targets (`recipient_kind = 'guardian'`, `phone_e164` snapshot). `in_app` and `push` always target `users` (admin, teacher, receptionist). Phone numbers are snapshotted at fan-out so the delivery log is evidence of what was actually sent even if the guardian's number is later edited (category M field-level LWW can rewrite `guardians.phone` at any time).

### 2.3 Retention

`notifications` and `notification_deliveries` are hard-delete retention data (ADR-6d): pruned at 180 days by the retention job (§5.2). `outbox_events` processed rows prune at 30 days; `dead` rows are kept until an admin resolves them. Financial *facts* are never here — a receipt SMS log is evidence of communication, not of money.

---

## 3. Transactional outbox

**Decision.** Every domain service that performs a business change with a notification consequence calls `emitEvent(tx, { eventType, entityType, entityId, payload, dedupeKey })` **inside the same Prisma transaction** as the business write. `outbox_events` is the only queue. A dispatcher drains it asynchronously. There is no direct "send SMS" call anywhere in business code.

Why this pattern is non-negotiable here: (a) *atomicity* — a payment that commits must eventually produce its receipt SMS, and a payment that rolls back must never produce one; calling a provider inside the request would violate both directions; (b) *the offline path funnels through the same services* — sync rebase handlers (sync-decision §5) call the identical `fees` service, so a payment replayed three days after collection emits its event with zero extra code (§10); (c) *decoupling* — fees/announcements/marks know nothing about channels, quotas, or providers.

**Rejected.** Direct provider calls in `after()` only (lost on process crash after commit, no retry ledger); Postgres `LISTEN/NOTIFY` or Supabase Database Webhooks as the trigger (fire-and-forget, no ordering/backoff ledger; the DB row *is* our ledger); a dedicated broker (over-engineering for a modular monolith — the outbox table gives at-least-once with full SQL observability).

**Two-stage pipeline, both idempotent:**

1. **Fan-out (event → notifications).** The dispatcher claims events with `SELECT … FOR UPDATE SKIP LOCKED WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY occurred_at LIMIT 100`, looks up the event's rules in `src/features/notifications/rules.ts`, resolves audiences via `recipients.ts`, renders templates (institute override → system default; recipient locale → institute default), applies preference/quota/quiet-hour gates, and inserts `notifications` rows — then marks the event `processed`, all in one transaction per event. Uniqueness on `(institute_id, dedupe_key)` for both tables makes a re-run after a crash insert nothing new.
2. **Delivery (notifications → channels).** `in_app` is complete at insert (the row is the delivery). `push` is sent inline by the dispatcher (cheap, fire-and-mostly-forget). `sms` rows are batched and published to QStash targeting `POST /api/v1/jobs/deliver-sms` (§6/§9) so each batch gets independent retries and rate control.

**Latency.** The dispatcher is invoked two ways: (a) the guarantee — the minutely cron tick (§5.2); (b) the fast path — any Server Action or sync-push Route Handler that emitted events calls `after(() => drainOutbox({ instituteId, eventIds }))`, per the sync spec's "post-ack side effects run via `after()`". `after()` is best-effort (the function can die); the cron sweep is the correctness backstop. A `SET NX` Upstash Redis lock (`lock:dispatch-outbox`, TTL 55 s) keeps concurrent drains from stampeding; `SKIP LOCKED` makes overlap harmless anyway.

```mermaid
sequenceDiagram
  participant SA as Server Action / sync rebase handler
  participant PG as Postgres (one tx)
  participant Q as Vercel Cron (* * * * *)
  participant D as GET /api/v1/cron/dispatch-outbox
  participant CH as channels: in_app | push | sms batch→QStash
  SA->>PG: business write + audit_logs + outbox_events(pending)  — COMMIT
  SA-->>D: after(): opportunistic drain (best-effort)
  Q->>D: minutely sweep (CRON_SECRET; the next tick is the retry)
  D->>PG: claim events FOR UPDATE SKIP LOCKED
  D->>PG: fan-out → notifications rows (dedupe_key unique)
  D->>CH: in_app = row itself; push inline; sms → QStash batch
  CH->>PG: notification_deliveries + status transitions
```

### 3.1 Event catalog (initial)

Event names follow ADR-4 (`<module>.<entity>.<past_verb>`); phase-0 infrastructure emits under the reserved `sync.*` namespace.

| `event_type` | Emitted by | Channels → audience | Template key(s) |
|---|---|---|---|
| `fees.payment.recorded` | fees service (online + sync replay) | `sms` → paying guardian; `in_app` → admin | `fees.payment_receipt`, `fees.payment_recorded_admin` |
| `fees.payment.held` | sync rebase handler (G1 duplicate hold) | `in_app` → admin (resolution task) | `fees.payment_held` |
| `fees.payment.voided` | fees service | `in_app` → admin | `fees.payment_voided` |
| `fees.invoice.generated` | generate-monthly-dues job | `in_app` → admin (batch digest, 1 row) | `fees.dues_generated_digest` |
| `fees.reminder.triggered` (`payload.stage`) | fee-reminders job | `sms` → guardian; final stage also `in_app` → admin | `fees.reminder.<stage>` |
| `announcements.announcement.published` | dispatch-announcements job / action | `sms` → resolved audience; `in_app`+`push` → staff/teachers in audience | `announcements.published` |
| `marks.result.published` | marks service (approve) | `sms` → guardians of the class; `in_app` → teachers | `marks.result_published` |
| `attendance.sheet.finalized` | attendance service (optional, per-institute toggle) | `sms` → guardians of absentees | `attendance.absent_notice` |
| `students.birthday_digest.compiled` | birthday-digest job | `in_app` → admin, receptionist | `students.birthday_digest` |
| `expenses.recurring_voucher.generated` | materialize-recurring-expenses job | `in_app` → admin | `expenses.recurring_generated` |
| `sync.mutation.dead_lettered` | sync push handler | `in_app` → admin | `sync.dead_letter_alert` |
| `notifications.sms_balance.depleted` | SMS delivery service (threshold cross) | `in_app`+`push` → admin | `notifications.low_balance` |

**Recipient resolution** happens at **fan-out time**, not emit time: audience specs in `rules.ts` are declarative (`{ kind: 'guardians_of_student', studentId }`, `{ kind: 'guardians_of_audience', classId?, sectionId?, batchId? }`, `{ kind: 'institute_role', role: 'admin' }`, `{ kind: 'user', userId }`) and `recipients.ts` resolves them against current enrollment/assignment data. A student who changed section between emit and fan-out gets the *current* truth; payload snapshots (amounts, receipt numbers) come from the event payload.

---

## 4. Channels

### 4.1 In-app — DB rows + polling; realtime deliberately deferred

The bell and inbox read `notifications WHERE channel = 'in_app' AND recipient_user_id = $me`. Reads:

- **Inbox page** (`/(institute)/notifications`): RSC reading the DAL directly. Per-user, dynamic — no `'use cache'` (session-derived, low reuse; caching per-user rows buys nothing).
- **Bell (unread count + latest 10):** React Query polling `GET /api/v1/notifications` with `refetchInterval: 60_000` + `refetchOnWindowFocus`, plus an explicit invalidation when the sync client completes a push/pull cycle (the moment offline-created work may have produced notifications). GET Route Handlers are not cached by default in Next 16.2, so every poll is fresh.
- **Mark read:** Server Actions `markRead(ids)` / `markAllRead()` setting `read_at` (authz: row's `recipient_user_id === session.userId`).

**Why polling, not realtime.** (a) This is an offline-first PWA: any device can be disconnected for days, so the UI must already tolerate staleness and reconcile on reconnect — a socket only shrinks online latency from ≤60 s to ~0 for messages that are minutes-tolerant (reminders, digests, admin alerts); (b) Supabase Realtime would introduce a second data client (`@supabase/supabase-js`) with its own auth: Realtime authorization derives from Supabase-signed JWTs and `auth.uid()`-style policies, while our stack authenticates with Auth.js and enforces tenancy via the `app.institute_id` GUC + Prisma extension (ADR-2) — bridging the two means minting parallel Supabase JWTs and maintaining a parallel RLS policy set; (c) connection quotas and one more failure mode, for one widget. **Documented option:** because we run on Supabase, Realtime (`postgres_changes` on `notifications` filtered by `recipient_user_id`, or a Broadcast channel written by the dispatcher) is a contained later upgrade — the schema needs zero changes; only the bell's transport swaps. Revisit if a product need appears that is genuinely latency-sensitive (e.g., live seat-collaboration cues).

### 4.2 Web Push — VAPID via `web-push`

- **Keys:** one platform-wide VAPID key pair; env vars `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (`mailto:`), validated in `src/lib/env.ts` (ADR-9). Package: `web-push`.
- **Subscription lifecycle:** permission is requested only behind an explicit "Enable push" toggle in profile settings (never on load — browsers punish unsolicited prompts). Client calls `registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` and `POST /api/v1/push-subscriptions`; upsert on `endpoint`. The service worker handles `pushsubscriptionchange` by re-subscribing and re-POSTing. Logout `DELETE`s the device's subscription. On send, a `404/410` from the push service sets `expired_at` (pruned by retention) — the *send path* is the garbage collector.
- **What the SW shows:** `src/offline/sw.ts` (Serwist source, per sync-decision §8) gains `push` and `notificationclick` handlers. `push` → `event.data.json()` → `self.registration.showNotification(title, { body, data: { url }, tag: dedupeKey, icon, badge })` — `tag` collapses duplicates if a retry double-fires. `notificationclick` focuses an existing client or `clients.openWindow(data.url)` to the deep link. Payloads carry only `notificationId`, rendered `title`/`body`, and a URL — never CNIC, phone numbers, or amounts beyond what the rendered body needs; payload ≤ 2 KB (spec limit 4 KB). Push is staff-facing convenience (admin alerts, teacher announcements); it is **never** the only channel for anything that matters — guardians have no browser we control, which is exactly why SMS exists.

### 4.3 SMS — provider abstraction with adapters

**Interface** (`src/server/services/notifications/sms/provider.ts`):

```ts
interface SmsProviderAdapter {
  readonly key: 'eocean' | 'twilio';
  readonly maxBatchSize: number;                       // bulk API cap per HTTP call
  send(batch: OutboundSms[], ctx: SmsAccountContext): Promise<SmsSendResult[]>;
  parseDlr(req: Request): Promise<DlrEvent[]>;         // webhook → normalized statuses (Zod-parsed)
  queryStatus?(providerMessageId: string, ctx: SmsAccountContext): Promise<DeliveryStatus>;
}
// OutboundSms = { deliveryId, to: E164, body, senderId, encoding: 'gsm7' | 'ucs2' }
// SmsSendResult = { deliveryId, providerMessageId?, accepted: boolean, errorCode? }
```

**Adapters.** Default: **Eocean** (Pakistani enterprise SMS aggregator; HTTP bulk API, PTA-registered **alphanumeric sender IDs** — a branded mask like `CITYACADEMY` per institute, registered through the gateway; local-loop delivery to Jazz/Telenor/Zong/Ufone at local rates). Fallback: **Twilio** (`twilio` npm) for development, non-Pakistan institutes, and continuity if the local gateway degrades — with the honest caveat that international A2P into Pakistan is costlier, subject to operator filtering, and alphanumeric sender support is unreliable, so it is a *fallback*, not a peer. The adapter registry picks per `institute_sms_settings.provider`; per-institute gateway credentials (when an institute brings its own account) live AES-GCM-encrypted in `credentials_encrypted`, otherwise platform credentials from env are used with the institute's `sender_id`.

**Character/Urdu handling.** `src/lib/sms-segments.ts` (isomorphic — the compose/template UI shows live cost): scans the body; pure GSM-7 → 160 chars/segment (153 when concatenated); any non-GSM-7 character (all Urdu script) → UCS-2 → **70 chars/segment (67 concatenated)**. Templates exist in `en` and `ur` locales; the renderer picks the guardian's `sms_locale` (field on `guardians`, default = `institute_sms_settings.default_locale`). The template editor warns when a rendered `ur` template with worst-case placeholder lengths exceeds 2 segments. Computed `segments` and `cost_paisa` (= segments × `rate_paisa_per_segment`) are stored on the notification and delivery rows.

**Cost controls** are enforced at fan-out (skip early, don't queue doomed sends) and re-checked at delivery: monthly quota (`sms_usage_counters` vs `monthly_quota_segments`), daily cap, balance (`balance_paisa` decremented in the same transaction as the delivery row), quiet hours (no SMS between `quiet_hours_start`–`quiet_hours_end` institute-local, ADR-8; such sends are re-scheduled to the window edge via `scheduled_for`, not skipped), and a 24 h per-`(template_key, phone)` dedupe window. Breaches produce `skipped` rows (`skipped_reason`) plus a `notifications.sms_balance.depleted` admin alert at the threshold — the system degrades loudly, never silently.

---

## 5. Scheduling on Vercel

### 5.1 `vercel.json` crons vs Upstash QStash

| Dimension | `vercel.json` crons | Upstash QStash |
|---|---|---|
| Trigger semantics | GET to a path on the production deployment | POST with body; cron schedules *and* one-off/delayed messages |
| Retries | **None** — a failed/timed-out tick waits for the next tick | Automatic, exponential backoff, configurable per endpoint |
| Dead-letter queue | None | Yes — browsable, re-drivable DLQ |
| Authenticity | `CRON_SECRET` bearer header (shared secret) | `Upstash-Signature` JWT, verified with rotating current+next signing keys (`@upstash/qstash` `Receiver`) |
| Payloads / fan-out | No body; schedule-only | Arbitrary body, deduplication IDs, flow control (rate + parallelism) — doubles as a work queue |
| Ops coupling | Tied to Vercel deployment lifecycle; UTC only; plan-limited frequency/count | Independent SaaS; UTC cron; already in our stack family (Upstash Redis is a fixed requirement) |
| Cost | Included | Pay-per-message (a minutely dispatcher ≈ 44k msgs/month — dollars, not tens) |

**Decision: the D7 hybrid (01-overview) — Vercel Cron is the schedule, QStash is the delivery queue.** Every scheduled tick is a `vercel.json` cron hitting `GET /api/v1/cron/<job_key>` behind `Authorization: Bearer ${CRON_SECRET}` (Zod-validated env, ADR-9); QStash is the **work queue**, never the scheduler — tick handlers enqueue per-message work that needs independent retries (SMS batches) as QStash messages targeting `POST /api/v1/jobs/<job_key>`, verified via `Upstash-Signature`. The table above dictates the split: crons have no retries, so ticks must be cheap, idempotent *selectors* — and every job in §5.2 is: a missed *dispatcher* tick self-heals next minute, and a failed *monthly dues generation* or *reminder ladder* run does **not** silently skip a day, because each hourly-gated job re-attempts any period that lacks a succeeded `job_runs` row — `job_runs` *is* the retry ledger. What genuinely needs per-message retries + a browsable DLQ (an SMS batch failing mid-blast) rides QStash. **Rejected:** QStash as sole scheduler (a second SaaS in the path of every tick, re-buying per message the retry ledger `job_runs` already provides — and a contradiction of D7, which binds the whole doc set); `vercel.json` crons alone (GET-only, no payloads, no retries/DLQ — a failed SMS batch would wait a full tick with no per-message backoff, and a cron cannot be a work queue). Manual re-runs and local dev use the same `curl -H "Authorization: Bearer $CRON_SECRET"` path on the cron handlers. Handler skeletons (illustrative):

```ts
// src/app/api/v1/cron/dispatch-outbox/route.ts — dynamic by default; no 'use cache' anywhere near jobs
export const maxDuration = 300;              // Vercel function limit for long drains
export async function GET(req: Request) { /* verify CRON_SECRET bearer → run job → JSON stats */ }

// src/app/api/v1/jobs/deliver-sms/route.ts — QStash-delivered work
import { Receiver } from '@upstash/qstash';
export async function POST(req: Request) { /* verify Upstash-Signature → deliver batch → JSON stats */ }
```

Every handler: authenticates its caller (`/cron/*`: `CRON_SECRET` bearer; `/jobs/*`: `Upstash-Signature` via the `@upstash/qstash` `Receiver`), acquires its `job_runs` row (`INSERT … ON CONFLICT DO NOTHING` on `uq_job_runs_job_key_institute_id_period_key`; conflict ⇒ already ran, return 200 `{ skipped: true }` so re-ticks and QStash retries don't double-run), processes in bounded batches, records `stats`, and returns 200 only on success — non-2xx triggers the QStash retry on `/jobs/*`; on `/cron/*` the failed period is re-attempted by the next tick through the `job_runs` gate, and a missed period pages via `health-scan` (11 §7).

**Timezone gating.** Vercel Cron fires in UTC; institutes have IANA timezones (ADR-8). Daily "local morning" jobs therefore run **hourly** and each run selects only institutes whose local time just entered the target hour; `job_runs.period_key` (local date) makes the gate idempotent across DST-free Pakistan and any future zone.

### 5.2 Cron catalog

| Job (`job_key`) | Schedule (UTC) | Endpoint | Owner service | Idempotency mechanism | Expected duration |
|---|---|---|---|---|---|
| `dispatch-outbox` | `* * * * *` | `GET /api/v1/cron/dispatch-outbox` | notifications | `SKIP LOCKED` claim + `dedupe_key` uniques + Redis `SET NX` lock | < 30 s typical; batches of 100 |
| `deliver-sms` | on-demand (QStash messages from dispatcher) | `POST /api/v1/jobs/deliver-sms` | notifications | delivery row status CAS + QStash `Upstash-Deduplication-Id` = batch hash | < 20 s per ≤100-msg batch |
| `generate-monthly-dues` | `0 * * * *` (hourly gate → local 00:30, billing day) | `GET /api/v1/cron/generate-monthly-dues` | fees | `uq_fee_invoices_institute_id_student_id_period` + `job_runs('YYYY-MM')` | 1–5 min per institute, chunked 500 students |
| `apply-late-fees` | `0 * * * *` (gate → local 01:30, after dues) | `GET /api/v1/cron/apply-late-fees` | fees | `late_fee_applications` unique key (08 §2.2) | < 1 min |
| `fee-reminders` (T-3 / due / overdue ladder) | `0 * * * *` (gate → local 09:00) | `GET /api/v1/cron/fee-reminders` | fees | event `dedupe_key = fees.reminder.<stage>:<invoice_id>` + `job_runs(local date)` | < 2 min |
| `monthly-close` | `0 * * * *` (gate → local 02:00, day 1; closes the prior month) | `GET /api/v1/cron/monthly-close` | fees | `job_runs('YYYY-MM' of the closed period)`; reconciliation checks are reads (08 §2.5) | 1–5 min |
| `birthday-digest` | `0 * * * *` (gate → local 07:00) | `GET /api/v1/cron/birthday-digest` | students | event `dedupe_key = birthdays:<institute>:<local date>` | seconds |
| `dispatch-announcements` | `*/5 * * * *` | `GET /api/v1/cron/dispatch-announcements` | announcements | claim via `UPDATE … SET status='published' WHERE status='scheduled' AND publish_at <= now() RETURNING` (also expires past `expires_at`) | seconds |
| `materialize-recurring-expenses` | `0 * * * *` (gate → local 06:00) | `GET /api/v1/cron/materialize-recurring-expenses` | expenses | `uq_expense_vouchers_institute_id_recurring_expense_id_period` | < 1 min |
| `ai-monthly-batch` | `0 * * * *` (gate → institute's pre-test-cycle day; 10 §8) | `GET /api/v1/cron/ai-monthly-batch` | question-bank | `job_runs(period)` + Message Batch `custom_id = generation.id` | < 1 min (submission only) |
| `ai-batch-poll` | on-demand (QStash delayed message, 15 min, re-enqueued until the batch ends — 10 §7) | `POST /api/v1/jobs/ai-batch-poll` | question-bank | batch status CAS; results keyed by `custom_id` | seconds |
| `health-scan` | `*/5 * * * *` | `GET /api/v1/cron/health-scan` | platform | stateless reads; alert dedupe in Redis (11 §7) | seconds |
| `cleanup-uploads` | `0 22 * * *` | `GET /api/v1/cron/cleanup-uploads` | platform | pure deletes with cutoffs (03 §8) | < 1 min |
| `retention` | `0 3 * * *` (daily) | `GET /api/v1/cron/retention` | platform | pure deletes with cutoffs — naturally idempotent | 1–10 min |

`retention` prunes: `sync_mutations` > 90 d (sync-decision §3.2 ledger), resolved `sync_conflicts`/`sync_dead_letters` > 30 d after resolution, `notifications`/`notification_deliveries` > 180 d, processed `outbox_events` > 30 d, `job_runs` > 90 d, `expired_at` push subscriptions, stale `sessions`/`login_history` per ADR-6. **It never touches tombstones**: tombstone compaction bumps the sync `epoch` and forces fleet-wide re-bootstrap (sync-decision §5), so it stays a deliberate, super-admin-initiated platform operation, not a cron.

**This catalog is normative** (per the scope statement: the platform cron catalog lives here, even for jobs owned by other modules). One `job_key`, one endpoint, one auth mechanism per job; the prefix rule is `/api/v1/cron/*` = Vercel Cron tick (GET, `CRON_SECRET`) and `/api/v1/jobs/*` = QStash-delivered work (POST, `Upstash-Signature`). Aliases in earlier drafts read as these keys and must be amended to them in the same PR: `generate-monthly-dues` (03's `generate-invoices`, 12's `invoice-run`); `dispatch-outbox` (03's `dispatch-notifications` — and the table it drains is `outbox_events` (§2.2); 03 §5.6's `notification_outbox` is this table); `dispatch-announcements` (03's `publish-scheduled-announcements`); `materialize-recurring-expenses`; `retention` (this doc's earlier `compaction`); `fee-reminders` (one job runs the whole ladder — 03's separate `overdue-reminders` tick is folded in); `job_runs` (11 metric #12's `cron_runs` is this table). 08 §0.1 and 10 §7 formerly placed cron ticks under `/api/v1/jobs/*`; both have since been amended and now use `GET /api/v1/cron/*` per the prefix rule.

**Reminder ladder detail.** Stages default `[-3, 0, +3, +7, +14]` days relative to `due_date` (plain `DATE`, ADR-8), overridable per institute in `institute_settings.fee_reminder_stages`. The scan selects unpaid/partially-paid invoices whose stage date equals the institute-local date, emits one event per (invoice, stage), and **groups by guardian phone at fan-out** — a guardian with three enrolled children receives one SMS enumerating all three balances (template `fees.reminder.<stage>`, multi-child variant), not three SMS (§7 cost rule). The ladder stops when the invoice is settled (fan-out re-checks balance at send time — an invoice paid between emit and fan-out is `skipped`, reason `expired`) and after the final stage escalates to an admin in-app defaulters alert.

---

## 6. Retry policy, poison handling, exactly-once-effect

**Error classification first (ADR-9):** every failure is an `AppError` with a code; codes are marked retryable (`NTF_PROVIDER_UNAVAILABLE`, HTTP 5xx/timeout, deadlock) or terminal (`NTF_INVALID_RECIPIENT`, `NTF_TEMPLATE_NOT_FOUND`, `NTF_RENDER_FAILED`, `NTF_OPTED_OUT`, quota/balance). Terminal failures never retry — they move the row to `failed`/`skipped` immediately with the code stored.

| Layer | Retry | Backoff | Max | Then |
|---|---|---|---|---|
| Vercel Cron tick → `/api/v1/cron/*` | none per tick (crons don't retry) — the next tick re-attempts any period without a succeeded `job_runs` row | tick cadence | until the period lapses | `health-scan` pages on a missed period (11 metric #12) |
| QStash → `/api/v1/jobs/*` | automatic on non-2xx | exponential (QStash-managed) | 5 | QStash DLQ + platform alert |
| Outbox event fan-out | dispatcher-managed via `attempts`/`next_attempt_at` | 1 m, 5 m, 15 m, 1 h, 6 h (cap) + jitter | 8 | `status='dead'`, `sync.dead_letter`-style admin in-app alert, visible in Outbox Health |
| SMS delivery attempt | new `notification_deliveries` row per attempt | QStash batch retry ×3, then dispatcher re-queue 1 h/6 h | 5 total over 24 h | notification `failed` |
| Web Push send | 1 retry inline on 5xx | — | 2 | `failed`; `410` → prune subscription, no retry |

**Poison handling.** A poison event (deterministic failure — e.g., render error from a bad template override) is detected by its terminal error class and goes `dead` on the *first* attempt, not after 8; the queue never wedges behind it (mirrors sync-decision §5 push semantics: deterministic rejection advances, transient retries). Dead events keep full payloads and are re-drivable one-click after the cause is fixed (template corrected), by resetting `status='pending', attempts=0` — safe because every downstream insert is dedupe-keyed.

**Exactly-once-effect** is achieved as *at-least-once execution × idempotent effects*, as a chain of keys:

1. Business change: `(deviceId, mutationId)` — owned by the sync spec — or the Server Action's transaction.
2. Event: `uq_outbox_events_institute_id_dedupe_key` (e.g. `fees.payment_receipt:<payment_id>`) — a payment replayed and `skipped` by sync dedupe emits nothing new; a re-run monthly job re-emits nothing.
3. Notification: `uq_notifications_institute_id_dedupe_key` (`<template_key>:<recipient>:<entity>[:<stage>]`) — re-fan-out inserts nothing.
4. Delivery: status CAS (`UPDATE … SET status='sending' WHERE id=$1 AND status='queued'`) + `uq_(notification_id, attempt_no)`; QStash deduplication ID on the batch message.
5. Provider edge — the honest limit: an HTTP timeout *after* the gateway accepted is ambiguous. Adapters that support it (`queryStatus`, keyed by our `deliveryId` passed as the client reference) probe before re-sending; where unsupported, we accept a rare duplicate SMS as the correct trade — the messages here are receipts and reminders, where a duplicate is an annoyance and a *lost* receipt SMS is a support call. No message class in this product (no OTPs) requires stronger.

---

## 7. Delivery status tracking & admin visibility

**Status lifecycle:**

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> sending: dispatcher claims (CAS)
  queued --> skipped: opt-out / quota / balance / expired
  sending --> sent: provider accepted (provider_message_id stored)
  sending --> queued: transient error (retry budget left)
  sending --> failed: terminal error / retries exhausted
  sent --> delivered: DLR webhook / push 201
  sent --> failed: DLR undeliverable
  queued --> dead: poison (terminal at fan-out)
```

**DLR ingestion:** `POST /api/v1/webhooks/sms/[provider]` — Zod-validated per ADR-9 (SMS webhooks are explicitly listed there), authenticated per adapter (Twilio `X-Twilio-Signature` HMAC; Eocean shared token + IP allowlist), mapped by `provider_message_id` → delivery row → notification `delivered_at`/`failed_at`. Unknown message IDs are logged and 200'd (never make a provider retry-storm us).

**Admin surface** at `src/app/(institute)/notifications/` (RSC pages + Server Actions):

| Tab | Contents | Permission |
|---|---|---|
| Inbox | own in-app notifications, mark read | `notifications:read` (all roles per ADR-5 row 14; teacher sees own only) |
| Delivery log | filterable table (channel, status, template, date, recipient search), per-notification attempt timeline with provider codes and cost | admin (`notifications:read` + admin role gate); receptionist sees fee-receipt SMS status only |
| Outbox health | pending/dead event counts, oldest-pending age, dead-event list with payload + one-click re-drive, QStash DLQ deep link | admin; `notifications:update` for re-drive |
| SMS usage | month-to-date segments/cost vs quota, balance gauge, low-balance threshold editor, quiet hours, sender ID | admin |
| Templates | override editor (locale tabs, live segment/cost preview, placeholder palette per key), reset-to-default | admin (`notifications:update`) |

Receptionists (C R per matrix) can trigger `resendReceiptSms(paymentId)` — which emits a fresh event with a new dedupe key suffix (`:resend:<n>`), counted against quota. The dashboard module's "notifications" widget reads the same in-app rows; the low-balance and dead-letter alerts land there too, so failures are impossible to miss.

---

## 8. Rate & cost governance, batching

- **Budget enforcement points:** fan-out (skip early) and delivery (re-check + decrement in the delivery transaction) — never provider-first. `sms_usage_counters` is updated in the same transaction as the delivery row, so quota accounting survives crashes exactly as far as the sends do.
- **Batching:** the dispatcher packs queued SMS into per-institute batches of ≤100 (≤ gateway `maxBatchSize`) per QStash message; adapters use bulk endpoints (one HTTP call, N personalized `{to, body}` entries). Announcement blasts to 500 guardians become ~5 provider calls, not 500 Vercel invocations.
- **Digesting (send fewer messages, not just cheaper ones):** guardian-level grouping of fee reminders (§5.2); birthday and dues-generation events produce one admin digest row, not per-student rows; announcement + reminder for the same guardian are *not* merged (different intents, different templates) — that's the line.
- **Rate control:** QStash flow control caps parallelism per endpoint (protects both the gateway and our Vercel concurrency); `@upstash/ratelimit` guards the webhook and bell-poll endpoints per ADR-9's `RATE_` semantics.
- **Visibility:** cost in integer paisa (ADR-7) on every delivery row rolls up into the SMS usage tab and the reports module's expense views; per-template cost attribution comes free from `template_key` on the row.

---

## 9. Offline stance

**Notifications are exclusively server-side.** Sync-decision §4 places notification/SMS logs in category **O**: no notification table exists in Dexie, the SW never intercepts `/api/v1/*` (network-only), and no device ever talks to an SMS provider. What offline users see locally (optimistic toasts, `_pending` badges, the provisional receipt) is UI state, not the notification system.

**Offline-created business changes trigger notifications at sync acceptance, automatically.** The chain: a receptionist records a payment offline → the mutation replays through `POST /api/v1/sync/push` → the rebase handler calls the *same* `fees` service the online Server Action calls → that service `emitEvent`s `fees.payment.recorded` **in the same transaction** that allocates the official receipt number → the push handler's `after()` kicks the dispatcher → the guardian's receipt SMS goes out seconds after sync, carrying the **official** `receipt_no` (`RCP-2026-000891`), never the provisional one — which is precisely why the SMS must wait for sync rather than being "queued offline". Consequences, stated plainly:

- A device offline for three days sends its receipt SMS three days late. Correct and accepted: the printed provisional slip is the at-collection acknowledgment; the SMS confirms the official record.
- Duplicate replays send nothing twice: sync dedupe (`skipped` mutations don't re-execute the service) plus the event `dedupe_key` (`fees.payment_receipt:<payment_id>`) are two independent guards.
- A payment **held** as a suspected duplicate (G1) does *not* SMS the guardian (no official number exists); it emits `fees.payment.held` → admin in-app resolution task. Confirmation later emits the normal `recorded` event with the newly allocated number.
- Scheduled sends (reminders, dues) are unaffected by client offline-ness entirely — they are born on the server. If the *institute's data* is behind because every device is offline, reminders still fire from the last-synced truth; an invoice paid-but-unsynced may get a reminder — the fan-out re-check minimizes the window, and the SMS body says "if already paid, please ignore" (template default).

---

## Open questions

1. **Pakistani gateway procurement.** Eocean is named as the default adapter; the actual contract (Eocean vs Jazz CMT vs Telenor enterprise vs a reseller), per-segment rate for `rate_paisa_per_segment`, and PTA sender-ID registration lead time (typically weeks) need the owner's decision before the fees module ships reminders. The adapter interface is provider-agnostic; only `eocean.ts` internals change.
2. **SMS billing model.** Is SMS cost passed through to institutes (prepaid `balance_paisa` top-ups — implies a small top-up/ledger flow in the platform module) or absorbed in the subscription (quota-only, `balance_paisa` unused)? Schema supports both; the platform module needs to know which to build.
3. **Absent-student SMS default.** `attendance.sheet.finalized` → absentee SMS is designed but toggle-defaulted OFF (cost-sensitive, and mid-day corrections could trigger apologetic follow-ups). Confirm the default with the pilot academy.
4. **`platform_job` RLS role.** This doc extends ADR-2's GUC pattern with `app.role = 'platform_job'` for cross-tenant drain queries on notification/outbox/job tables only. Foundations should ratify this in an amendment so 12-security documents it as first-class rather than per-module precedent.
5. **Reserved infra event namespace.** Event names here use `sync.*` and propose `platform.*` beyond ADR-4's `<module>.*` grammar; needs a one-line foundations amendment.
6. **Quota defaults.** `monthly_quota_segments = 3000` / `daily_cap_segments = 500` are guesses for a 300-student academy (~2 reminder waves + receipts). Validate against the pilot's real invoice counts before hard-coding seed values.
