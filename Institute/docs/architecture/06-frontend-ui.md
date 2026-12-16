# 06 — Frontend & UI Architecture

**Status:** Accepted · **Date:** 2026-07-26 · **Depends on:** `00-foundations.md` (binding), `context/sync-decision.md` (binding), `context/nextjs16-brief.md` (binding), `05-offline-pwa.md` (binding for SW caching & offline navigation)

This document defines the client-side architecture: rendering policy, component system, forms, data layer, tables, charts, layout, UX states, and accessibility. It does not re-decide tenancy, IDs, RBAC, money, dates, or any sync semantics — those are owned upstream.

---

## 1. Folder structure

The canonical tree from 00-foundations ADR-1 is reused verbatim; this section only **expands the frontend-relevant leaves**. Nothing below adds a top-level directory or renames a foundations path.

```
src/
├── app/                          # Routing shell ONLY — no business logic
│   ├── (auth)/                   # login, forgot-password (public)
│   ├── (platform)/               # super-admin console (institutes, admins)
│   ├── (institute)/              # tenant app: one segment per module
│   │   ├── dashboard/  students/  teachers/  classes/  subjects/
│   │   ├── attendance/ fees/  expenses/  announcements/
│   │   ├── question-bank/  test-sessions/  marks/  reports/
│   │   └── portal/               # teacher portal surface
│   ├── api/v1/                   # Route Handlers: sync/, webhooks/, exports/, auth/
│   ├── layout.tsx  manifest.ts  forbidden.tsx  unauthorized.tsx
│   ├── globals.css               # Tailwind v4 entry + @theme tokens (§3)
│   └── providers.tsx             # 'use client': QueryClient, ThemeProvider, Toaster, Tooltip
├── features/<module>/
│   ├── components/               # Tier-3 feature components (server + client)
│   │   └── <noun>-<thing>.tsx    #   e.g. fee-receipt-card.tsx, admission-wizard/
│   ├── hooks/                    # client hooks for this module
│   │   ├── keys.ts               #   React Query key factory (online-only reads)
│   │   ├── use-<entity>.ts       #   Dexie useLiveQuery wrappers (offline entities)
│   │   └── use-<entity>-mutations.ts  # local-first mutation hooks → src/offline outbox
│   ├── actions.ts                # Server Actions — the module's write API
│   ├── queries.ts                # RSC read functions ('use cache' lives here) — the read API
│   ├── schemas.ts                # Zod schemas shared client/server (ADR-9)
│   ├── permissions.ts            # module permission constants (ADR-5)
│   └── types.ts                  # DTOs incl. chart/table contracts
├── server/                       # server-only core (unchanged; see backend doc)
├── lib/                          # money.ts, dates.ts, ids.ts, errors.ts, env.ts, permissions/
├── offline/                      # db.ts, outbox.ts, sync-client.ts, hlc.ts, crypto.ts, sw.ts
├── components/
│   ├── ui/                       # Tier-1: shadcn/ui vendored primitives (§3)
│   ├── data-table/               # Tier-2 composites: table shell, toolbar, pagination
│   ├── charts/                   # themed recharts wrappers (§8)
│   ├── calendar/                 # month-grid.tsx (attendance calendar)
│   ├── layout/                   # app-sidebar.tsx, topbar.tsx, page-header.tsx
│   ├── states/                   # empty-state.tsx, error-state.tsx, skeletons/
│   ├── inputs/                   # money-input.tsx, phone-input.tsx, cnic-input.tsx, date-picker.tsx
│   └── command-palette.tsx  confirm-dialog.tsx  sync-badge.tsx  offline-banner.tsx
├── hooks/                        # cross-module: use-online-status.ts, use-permission.ts,
│   │                             #   use-media-query.ts, use-session-snapshot.ts
├── stores/                       # zustand: ui-store.ts ONLY (§6.3)
└── proxy.ts
```

Rules of engagement (lint-enforced with `eslint-plugin-boundaries`, per ADR-1):

- `app/` files import from `features/*` and `components/*`; they contain composition only (`page.tsx` ≈ 20 lines).
- Feature `components/` may import `components/*` (down-tier) and their own module; **never** another feature's internals. Cross-module UI (e.g. dashboard rendering a fees chart) consumes the other module's exported `types.ts` contract and public components only.
- `queries.ts` / `actions.ts` are the only files that touch `src/server`; feature `hooks/` are the only files that touch `src/offline`.

---

## 2. RSC vs Client Component policy (the offline-first resolution)

The tension: Next.js wants reads on the server (RSC + DAL); the sync spec mandates that *"the server is never on the read path of an offline-capable screen"* — offline screens read Dexie via `useLiveQuery`. We resolve this by **classifying every route segment into exactly one of three rendering classes** and enforcing the class in CI.

### 2.1 The three classes

| Class | Rendering | Data read path | Data write path | Segments |
|---|---|---|---|---|
| **A — Server-first** | RSC pages, `'use cache'` reads, streamed Suspense holes | `features/<m>/queries.ts` → DAL | Server Actions | `(auth)`, `(platform)`, `reports`, `question-bank`, `test-sessions` (setup), `announcements` (composer), audit views, settings |
| **B — Offline shell** | **Fully static prerendered shell** (no request-time server data in the render tree) + client-component islands | Dexie `useLiveQuery` only | Outbox enqueue + optimistic mirror row (sync spec §5) | `dashboard`, `students`, `teachers` (read), `classes`, `subjects`, `attendance`, `fees` (collection/ledger), `expenses` (entry), `marks` (entry), `portal` |
| **C — Hybrid widget** | Class-B shell hosting widgets that *switch data source at runtime* | Online: React Query → Route Handler (server-computed); Offline: Dexie mirror + “as of last sync” badge | n/a (read-only widgets) | `dashboard` financial aggregates only (sync spec §10) |

**Class B is the load-bearing decision.** For a route to work offline, three things must hold: (1) its screen components are client islands registered in the offline shell's route map, so the single precached `/shell` document can render them — per-route documents are *not* precached (`05-offline-pwa.md` §1.4); (2) no `cookies()`/`headers()`/session call sits in the page render path (it would force request-time rendering and split the online render from the shell-hosted one); (3) all data comes from client islands reading Dexie. The fully static shell still pays off online — instant `'use cache'` document loads — it just isn't the offline delivery mechanism. Therefore:

- Class-B `page.tsx` files render layout + client islands only. With `cacheComponents: true` the static shell is prerendered automatically; there are no dynamic holes on these routes *by construction*.
- **Auth on Class B is client-guarded, server-enforced.** `proxy.ts` does optimistic redirects when online (its only job, per foundations). Offline, the SW serves the precached `/shell` document; a `<RequireSession>` client guard reads the `session_cache` snapshot (sync spec §7) and redirects to `/login` if absent/expired, and hides UI per the offline permission catalog (ADR-5). This is UX gating only — every Server Action and sync mutation re-authorizes server-side, so a cached shell in the wrong hands exposes chrome, not data (the Dexie mirror is separately role-scoped and PIN-locked per sync spec §7).
- **Client navigation offline:** App Router navigations fetch RSC payloads over the network, and RSC payloads are **NetworkOnly — never cached by the SW** (they are auth-scoped, per-session content; caching them risks cross-user leakage on shared reception PCs — `05-offline-pwa.md` §1.5, binding). Class-B documents are *not* individually precached either: offline, the soft-nav's RSC fetch fails, Next degrades to a full browser navigation, and the SW answers it with the single precached `/shell` document, whose client-side route map renders the matching offline screen (05 §1.4). Class-A routes are simply unavailable offline and their nav items render disabled with an offline badge (§10).
- **CI check:** the build output must list every Class-B route as static (`○`); a script diffs the route manifest against a checked-in `offline-routes.json` and fails the build if a Class-B route went dynamic. This turns "someone added `await cookies()` to the students page" from a silent class violation (and a slower online shell) into a red PR.

### 2.2 How `'use cache'` still earns its keep

Class A is where Next 16.2's caching model pays for the framework. Conventions:

- Cached read functions live in `features/<module>/queries.ts`. The DAL verifies the session **outside** the cached scope, then calls an inner function marked `'use cache'` with only serializable args — `(instituteId, scopeArgs, params)` — so cache keys are correct and no runtime API is touched inside the boundary (brief §5).
- **Tag convention (owned by the API doc — 03 §4.1's grammar is binding):** every tag comes from the `cacheTagFor` helper (`src/lib/cache-tags.ts`, 07 §0) — `{module}:{instituteId}` for a module's collection scope, `{module}:{instituteId}:{qualifier}` for narrower scopes (entity ids, periods, report keys), with the institute id always in the fixed second segment; 03 sanctions `platform:{resource}` for super-admin data, which sits outside tenant scope. Example: the defaulters report caches with `cacheTag(cacheTagFor('fees', instituteId))` and `cacheLife('hours')`.
- **Invalidation:** Server Actions call `updateTag(tag)` for read-your-own-writes; the sync apply path (Route Handlers, not actions) and jobs call `revalidateTag(tag, 'max')`. Because online Server Actions and sync appliers funnel through the same services layer (sync spec §3.1), a payment applied *from a device's outbox* invalidates the same `fees:{instituteId}:…` tags that an online payment does — Class-A reports and Class-C widgets never serve numbers staler than the last sync apply plus their `cacheLife`.
- Class-C dashboard aggregates: a GET Route Handler (`/api/v1/dashboard/*`) delegates to a `'use cache'` helper (the directive cannot sit in the handler body — brief §14), so ten receptionist dashboards polling every 60 s hit the cache, not Postgres.

**Rejected:** making everything a client-side Dexie read ("local-first everywhere"). Reports, question bank, and the platform console are online-only by sync-spec fiat, often heavy (P&L over years of ledger rows), and benefit from server compute + `'use cache'`. Also rejected: SSR-ing Class B when online and hydrating differently offline — two render paths for the same screen is a correctness and testing tax with no user-visible win, since Dexie reads are already sub-millisecond.

---

## 3. Component architecture

### 3.1 shadcn/ui installation strategy

- Install with the `shadcn` CLI into `src/components/ui` (foundations fixes this path). Components are **vendored source, not a dependency** — we own them. Runtime deps: `radix-ui` primitives, `class-variance-authority`, `tailwind-merge`, `clsx`, `lucide-react` (icons), `cmdk`, `sonner`, `next-themes` (the CLI wires these).
- **Modification policy:** Tier-1 files may be edited (that is the point of vendoring), but every deviation from upstream carries a `// @modified: <reason>` header comment so a future re-generation diff is reviewable. New primitives are added via the CLI, never hand-rolled if a shadcn equivalent exists.
- Baseline install set (phase 0): `button input label select textarea checkbox radio-group switch dialog sheet drawer dropdown-menu popover tooltip command table tabs badge card alert alert-dialog skeleton separator avatar breadcrumb calendar form sonner scroll-area pagination chart`.

### 3.2 Design tokens — Tailwind v4 `@theme`

Tailwind v4 is CSS-first; there is no `tailwind.config.ts` for tokens. `src/app/globals.css` defines the system:

```css
@import "tailwindcss";

@theme {
  --font-sans: "Inter", ui-sans-serif, system-ui;
  --font-urdu: "Noto Nastaliq Urdu", serif;
  --radius: 0.5rem;
  /* brand scale (raw values) */
  --color-brand-50: oklch(0.97 0.02 250); /* … through --color-brand-950 */
}

/* semantic tokens: light + dark, consumed by shadcn components */
:root { --background: …; --foreground: …; --primary: …; --destructive: …;
        --chart-1: …; /* … --chart-5 */ }
.dark  { --background: …; /* dark values */ }

@theme inline { --color-background: var(--background); /* map semantics into Tailwind */ }
```

Rules: components use **semantic utilities only** (`bg-background`, `text-muted-foreground`, `border-destructive`); raw brand-scale colors appear only inside the semantic token definitions. Status colors for domain states are tokens too: `--status-present/absent/late/leave/half-day`, `--status-paid/partial/overdue/held`, so attendance chips and fee badges are themable and dark-mode-correct without per-component overrides. Fonts are self-hosted via `next/font` (no CDN — the app must boot offline).

### 3.3 Component tiers and naming

| Tier | Location | Nature | Examples |
|---|---|---|---|
| 1 — Primitives | `src/components/ui/` | shadcn vendored, style-only, domain-free | `button.tsx`, `dialog.tsx` |
| 2 — Composites | `src/components/<group>/` | Assembled patterns, domain-free, app-wide | `data-table/`, `states/empty-state.tsx`, `inputs/money-input.tsx`, `layout/page-header.tsx`, `sync-badge.tsx` |
| 3 — Feature | `src/features/<m>/components/` | Domain-aware, module-scoped | `fee-receipt-card.tsx`, `attendance-sheet-grid.tsx`, `admission-wizard/` |

Naming: kebab-case files (ADR-4), one exported PascalCase component per file, name matches file (`fee-receipt-card.tsx` → `FeeReceiptCard`). Feature components are prefixed with the module noun to keep imports unambiguous. `'use client'` sits on the smallest possible leaf — Tier-3 pages are server components that compose client islands, never the reverse. Promotion rule: a Tier-3 pattern used by a second module is either genericized into Tier 2 (dropping domain types) or re-exported via the owning module's public surface — never deep-imported.

Domain-aware Tier-2 inputs are deliberate: `money-input.tsx` (formats PKR, emits integer paisa via `src/lib/money.ts` — no component ever holds a float), `cnic-input.tsx` (13-digit mask, B-Form variant), `phone-input.tsx` (PK mobile normalization for SMS deliverability), `date-picker.tsx` (emits `YYYY-MM-DD` civil-date strings for `DATE` columns per ADR-8, never `Date` objects at midnight).

---

## 4. Theming, dark mode, RTL/Urdu readiness

- **`next-themes`** with `attribute="class"`, `defaultTheme="system"`, `enableSystem`, `disableTransitionOnChange`. `<ThemeProvider>` lives in `providers.tsx`; `suppressHydrationWarning` on `<html>`. Toggle in the topbar profile menu. Theme choice persists in `localStorage`, which works offline (a cookie-based SSR theme would not — Class-B shells are static).
- All theme response is CSS-variable-driven (§3.2); **no `dark:` utility may reference a raw color** — `dark:` variants are allowed only for structural tweaks (shadows, borders). Charts read `--chart-*` tokens so recharts follows the theme with zero JS.
- **RTL/Urdu readiness (readiness, not delivery):** all spacing/positioning uses logical properties (`ms-/me-/ps-/pe-`, `start-/end-`, `text-start`) — enforced by ESLint rule banning `ml-/mr-/pl-/pr-/left-/right-` utilities from day one, because retrofitting is a full-codebase sweep. `--font-urdu` token and `lang="ur"` span convention exist for mixed-script student/guardian names. Full `dir="rtl"` UI translation is out of scope for v1 (Open question 1); the constraint we accept now is merely "don't write code that makes it impossible."

---

## 5. Forms

**Stack:** `react-hook-form` + `@hookform/resolvers` (`zodResolver`) + the shadcn `form.tsx` field wiring (which provides label association, `aria-invalid`, `aria-describedby` for free). **One schema, two parses (ADR-9):** the form resolves against `features/<module>/schemas.ts`; the Server Action or outbox enqueue re-parses the same schema. The client parse is UX; the server parse is the contract. **Invalid payloads are never enqueued** — the outbox only ever carries schema-valid mutations, so `VAL_*` dead letters indicate version skew, not user typos.

**Error display conventions (uniform across the app):**

| Error source | Display |
|---|---|
| Zod field issue (client or `VAL_*` `details.issues` from server) | Inline `<FormMessage>` under the field; server issues mapped back via `form.setError(path, …)`; focus moves to first invalid field |
| Domain error (`FEE_*`, `STU_*`, terminal) | `<Alert variant="destructive">` at top of form with the human message; error `code` rendered small for support |
| Retryable/infra (`SYNC_*`, `RATE_*`, network) | `sonner` toast with Retry action; form state preserved |
| Offline submit on an offline-capable form | **Not an error.** Enqueue succeeds; toast “Saved on this device — will sync” + `_pending` styling on the row (§9) |
| Offline submit on an online-only form | Submit button disabled pre-emptively with tooltip “Requires connection” (never let the user type a paper for nothing — composer-level offline banner) |

Server Actions return the ADR-9 union `{ ok } | { ok: false, error }`; a shared `applyActionError(form, error)` helper in `src/lib/errors.ts` (client-safe part) performs the mapping above so every feature behaves identically.

**Multi-step admission form pattern** (`features/students/components/admission-wizard/`), the template for all wizards:

1. One master Zod schema (`admissionSchema`) composed of step sub-schemas: `personalStep`, `guardiansStep` (array of guardians, multiple phones, emergency contact, CNIC/B-Form), `enrollmentStep` (class/section/batch triple + subjects), `feesStep` (structure selection, optional admission-fee collection). Steps validate with the sub-schema on “Next”; the final submit parses the master schema.
2. One `useForm` instance for the whole wizard (values survive step navigation); the stepper is plain component state. No zustand.
3. **Draft autosave:** wizard values persist (debounced 1 s) to a client-only Dexie table `form_drafts` (`'id, userId, kind, updatedAt'`) keyed by a client UUIDv7. This table is UI-owned, never synced, purged on submit/discard and by a 30-day sweep — it is outside the sync spec's tables and stays that way. A receptionist who loses power mid-admission loses nothing.
4. Submit enqueues **one semantic mutation** (e.g. `students.admit` with nested student + guardians + enrollment args, plus an optional linked `fees.recordPayment`) so the server applies the aggregate atomically per sync spec §5; the student id is the client-generated UUIDv7 (ADR-3), so the receipt can reference the student even though both were created offline.

---

## 6. Data layer

Three kinds of state, three owners, zero overlap:

### 6.1 Local-first state (offline-capable entities) — Dexie, not React Query

For every Class-B screen, **the Dexie mirror is the single source of truth** and `useLiveQuery` (from `dexie-react-hooks`) is the read primitive — this is ratified by the sync spec and not renegotiated here. Conventions:

- Feature hooks wrap raw queries: `useStudents(filter)`, `useStudentLedger(studentId)`, `useAttendanceSheet(classId, sectionId, batchId, date)` in `features/<m>/hooks/`. Components never import `src/offline/db.ts` directly — the hook layer is where index choices live (every offline read is a single-index Dexie lookup, per sync spec §2).
- Mutation hooks (`useRecordPayment()`, `useMarkAttendance()`, `useAdmitStudent()`) call `enqueueMutation()` from `src/offline/outbox.ts`, which writes the outbox entry **and** the optimistic `_pending` mirror rows in one Dexie transaction (sync spec §5 sequence). The hook returns `{ mutate, isPending }` with the same shape as a React Query mutation so call sites are uniform.
- **No React Query cache for these entities.** Wrapping Dexie in RQ would add a second stale cache above a live one — `liveQuery` already re-renders on sync pull. This is the explicit resolution of “requirements say React Query” vs “sync spec says Dexie”: React Query is used where the server is the source of truth (below), Dexie where the device is.

### 6.2 Server state (online-only surfaces) — TanStack React Query

Used for Class-A client interactivity and Class-C widgets: report parameter exploration, question-bank search, notifications inbox, dashboard aggregates, audit browsing, sync-conflict/dead-letter admin screens, platform console tables.

- **Query key factory per module** in `features/<m>/hooks/keys.ts`, shape `[module, view, params]`:

  ```ts
  export const reportKeys = {
    all: ['reports'] as const,
    defaulters: (f: DefaulterFilters) => [...reportKeys.all, 'defaulters', f] as const,
    pnl: (range: MonthRange)          => [...reportKeys.all, 'pnl', range] as const,
  };
  ```

  Ad-hoc string keys are lint-banned (`@tanstack/eslint-plugin-query` + a local rule requiring keys import from a `keys.ts`).
- `queryFn`s call GET Route Handlers under `/api/v1/**` (never Server Actions as readers). Defaults in `providers.tsx`: `staleTime: 60_000`, `retry` gated on the error envelope — retryable codes (`SYNC_`, `RATE_`, 5xx) up to 3 with backoff; terminal codes (`VAL_`, `PERM_`, `AUTH_`, domain) never retried. `networkMode: 'online'` (default) is correct here: these features are online-only, and paused queries render the offline state (§9), not spinners.
- **Online-only mutations** (approve, void, publish, announce, AI-generate) are Server Actions invoked through `useMutation({ mutationFn: theAction })`. On success: the action already ran `updateTag` server-side; the client invalidates by key-factory prefix (`queryClient.invalidateQueries({ queryKey: reportKeys.all })`) and calls `router.refresh()` when an RSC region on the same screen must update. This two-sided invalidation (tags for server cache, keys for client cache) is the standard recipe; deviations are code-review flags.

### 6.3 UI state — component state, URL, and exactly one zustand store

- **URL is the state container for anything shareable/back-button-worthy:** table filters, tabs, date ranges, wizard step — via `nuqs` (typed `useQueryState` for App Router). Works offline on Class-B routes because it is client-side routing.
- **`src/stores/ui-store.ts` (zustand + `persist` to `localStorage`)** holds exactly: sidebar collapsed, command-palette open, density preference, dismissed-banner ids. Justification: cross-cutting chrome state consumed by distant components (topbar toggle ↔ sidebar) that must survive reload offline; React context would re-render the whole shell. **Rejected uses of zustand:** any domain data (owner: Dexie/RQ), form state (owner: RHF), session (owner: `session_cache` snapshot), sync status (owner: Dexie `sync_state` via `useLiveQuery` → `<SyncBadge>`). A second store requires an ADR note in this file.

---

## 7. Tables

**Stack:** `@tanstack/react-table` (headless) + shadcn table markup, wrapped once in `src/components/data-table/` (Tier 2): `data-table.tsx`, `data-table-toolbar.tsx`, `data-table-pagination.tsx`, `data-table-column-header.tsx` (sort affordance), `data-table-faceted-filter.tsx`. Features pass columns + data; the shell provides selection, column visibility, sticky header, and the states of §9.

**Virtualization policy:** `@tanstack/react-virtual` row virtualization is mandatory when the row source is *unbounded and local* (Dexie lists render fully client-side — an institute can hold 5,000+ students) and forbidden for server-paged tables (page size caps the DOM; virtualization would only complicate a11y). Threshold: any local list that can exceed ~200 rows ships virtualized from day one.

**Standard toolbar:** search input (client-side, 200 ms debounced, hits Dexie indexes for local tables / becomes a server query param for paged tables) · faceted filters (status, class/section/batch, date range) reflected into the URL via `nuqs` · column visibility · export menu. **Export is server-rendered and online-only** (PDF/Excel/CSV via `/api/v1/exports/*`, per sync spec §10): the button disables offline with tooltip “Exports require connection”, and the current URL filter state is what gets posted, so WYSIWYG-filtered exports are free.

**Pagination vs infinite scroll vs virtualized-full-list, per screen:**

| Screen | Source | Pattern | Why |
|---|---|---|---|
| Students list | Dexie | Virtualized full list, client filter/sort | Whole scope is local; paging a local list is friction |
| Student ledger / payment history | Dexie | Plain table (bounded per student) | Rarely >100 rows |
| Fee day-book (payments by date) | Dexie | Virtualized, date-range filter default “today” | Unbounded over time, local |
| Attendance register | Dexie | Grid, one class-section — bounded | Marking surface, not a browse table |
| Teachers list | Dexie | Plain table | Dozens of rows |
| Question bank | Server (RQ) | Server pagination (page/limit), faceted filters | Online-only, large, searchable |
| Audit logs / sync conflicts / dead letters | Server (RQ) | **Cursor** “Load more” infinite | Append-only streams; offsets drift under writes |
| Report tables (defaulters, collections, P&L detail) | Server (RSC/RQ) | Classic numbered pagination | Print/export parity needs stable page boundaries |
| Notifications inbox | Server (RQ) | Infinite scroll | Feed semantics |
| Platform institutes | Server (RSC) | Plain table | Dozens of rows |

---

## 8. Charts, calendar, command palette, notifications UI

### 8.1 Charts — recharts

`recharts` (already the substrate of shadcn's `chart.tsx`, which supplies the themed container/tooltip/legend reading `--chart-*` tokens). Wrappers live in `src/components/charts/`; they are client components, lazy-loaded (`next/dynamic`) since recharts is the heaviest UI dependency and must not sit in the shell's critical path. Data contracts live in the owning module's `types.ts`; **paisa crosses the DTO edge as `number`** after a safe-integer assertion in `src/lib/money.ts` (aggregates fit comfortably; `BigInt` does not survive JSON), formatted for axes/tooltips by the same lib (ADR-7).

Dashboard chart inventory (Class-C: server-computed online via `/api/v1/dashboard/*`, Dexie-mirror fallback offline with “as of last sync” badge — sync spec §10):

| Widget | Chart | Contract (module `types.ts`) |
|---|---|---|
| Fee collection graph | Bar+line combo, 12 months | `FeeCollectionPoint { month: 'YYYY-MM'; invoicedPaisa: number; collectedPaisa: number }` (fees) |
| Pending fees breakdown | Stacked bar by class | `PendingByClass { classId: string; className: string; pendingPaisa: number; overduePaisa: number }` (fees) |
| Expense graph | Donut by category + monthly trend line | `ExpenseSlice { category: ExpenseCategory; amountPaisa: number }` · `ExpensePoint { month: string; amountPaisa: number }` (expenses) |
| Income vs expense | Dual-line, 12 months | `PnlPoint { month: string; incomePaisa: number; expensePaisa: number }` (dashboard) |
| Attendance summary | Today donut + 30-day sparkline | `AttendanceToday { status: AttendanceStatus; count: number }` · `AttendancePoint { date: 'YYYY-MM-DD'; presentPct: number }` (attendance) |

Non-chart widgets (stat cards: total students, active teachers, monthly income/expense; upcoming tests; birthdays; recent announcements; quick actions) share `StatCardData { label; value; deltaPct?; asOf? }` from `features/dashboard/types.ts`. Every Class-C payload carries `asOf: string` (ISO instant) so the badge is data, not inference.

### 8.2 Calendar views

Attendance calendar = a **custom month grid** (`src/components/calendar/month-grid.tsx`) over `date-fns` v4: 7×6 CSS grid, day cells render status chips/heat from `DayAttendanceSummary { date: 'YYYY-MM-DD'; present: number; absent: number; late: number; leave: number; halfDay: number }`. Dates are civil `YYYY-MM-DD` strings end-to-end (ADR-8) — the grid never constructs midnight `Date`s. **Rejected:** `react-big-calendar`/FullCalendar — they solve event scheduling; we need a heat/summary month view, and they fight both Tailwind and bundle budget. The shadcn `calendar` (react-day-picker) primitive remains for *date picking* only.

### 8.3 Command palette — cmdk

`⌘K / Ctrl+K`, `src/components/command-palette.tsx`. Scope (v1, deliberately narrow): (1) **navigation** — the §10 nav tree, permission-filtered, online-only items marked; (2) **student quick-search** — name / admission no / guardian phone against Dexie indexes, so search works offline, jumping to profile/ledger; (3) **quick actions** — “Record payment”, “Mark attendance”, “New admission”, “New expense”, permission-gated, each opening the relevant screen or dialog. Explicitly out of scope v1: server full-text search across all entities, and actions-with-arguments in the palette (“collect 3500 from Ali”) — both are Open question 3.

### 8.4 Notifications UI

- **Transient:** `sonner` `<Toaster richColors position="bottom-right">` in `providers.tsx`. Policy: success toasts 4 s; error toasts sticky with action; sync milestones only for state *transitions* (queue flushed, device revoked, update-ready — sync spec §8's update toast) — never per-mutation spam.
- **Inbox:** topbar bell + unread badge, opening a `<Sheet>` list. In-app notifications are **server state** (notification logs are online-only, sync spec §4 cat O): React Query, `notificationKeys.list()`, 60 s `refetchInterval` while visible; mark-read is a Server Action + key invalidation. Offline the bell shows the §9 offline treatment — but **announcements remain readable offline** (category R, pulled), listed on their own page; the inbox is delivery history, not the content store.
- Web-push permission UX: a dismissible settings card, never a nag-on-load modal (browser permission prompts on load train users to click Block). SW push plumbing is owned by the notifications architecture doc.

---

## 9. UX state standards — the states matrix

Every screen must handle five states; Tier-2 components make the right thing the easy thing. Skeletons mirror the real layout (a table skeleton has the table's columns), shipped per-surface in `src/components/states/skeletons/` and used both by RSC `loading.tsx` files and client `isPending` branches.

| Surface type | Loading | Empty | Error | Offline |
|---|---|---|---|---|
| Class-A RSC page | Segment `loading.tsx` skeleton via Suspense | `<EmptyState icon title description action>` | Segment `error.tsx` with `<ErrorState code requestId retry>`; `forbidden.tsx`/`unauthorized.tsx` via authInterrupts | Route unreachable; nav item pre-disabled with “online only” badge |
| Class-A/C client widget (RQ) | Skeleton on `isPending` | `<EmptyState>` | `<ErrorState>` inline + retry (respecting §6.2 retry gating) | Paused query → Class-C: mirror data + “as of last sync” badge; others: `<OfflineState>` panel |
| Class-B Dexie list | Skeleton while `useLiveQuery` is `undefined` (first paint only) | `<EmptyState>` with primary action (“Admit your first student”) | Dexie errors are programming errors → error boundary + “Reload” | Fully functional — this is the product |
| Form submit | Button spinner + disabled, inputs read-only | n/a | §5 conventions | Offline-capable: enqueue + “will sync” toast; online-only: pre-disabled submit |
| Row/entity level | — | — | Dead-lettered mutation → row error chip linking to the sync review screen | `_pending` rows: subtle dashed start-border + clock icon; provisional receipt numbers styled `PRV-…` with tooltip (sync spec §6) |

**Global offline indicators (exactly three, to avoid banner blindness):** (1) `<SyncBadge>` in the topbar — live from Dexie `sync_state`/outbox counts: `synced · n pending · syncing · error`, escalating to red with “N unsynced · last synced Xh ago” per sync spec §9; (2) a slim `<OfflineBanner>` under the topbar when `navigator.onLine` is false (“Working offline — changes save on this device”), switching to the sync spec's re-login banner past `offlineGraceUntil`; (3) per-row `_pending` styling. `useOnlineStatus()` (in `src/hooks/`) combines `online/offline` events with the last sync outcome, because `navigator.onLine` lies on captive portals.

---

## 10. Layout blueprint

### 10.1 Application frame

`(institute)/layout.tsx`: CSS grid — fixed-width collapsible sidebar (`16rem`/`4rem` icon rail), topbar (`3.5rem`), scrollable content with `<PageHeader title breadcrumbs actions>` per page. The frame is client-component chrome composed by both the real routes and the offline `/shell` entry (05 §1.4), so it renders identically on- and offline.

**Sidebar** (`src/components/layout/app-sidebar.tsx`): driven by a typed nav config in `src/lib/navigation.ts`:

```ts
type NavItem = { label: string; href: Route;            // typedRoutes
                 icon: LucideIcon; permission: Permission; // ADR-5 catalog
                 offlineCapable: boolean; children?: NavItem[] };
```

Groups: **Overview** (dashboard) · **People** (students, teachers) · **Academics** (classes, subjects, attendance) · **Finance** (fees, expenses) · **Assessment** (question-bank, test-sessions, marks) · **Communication** (announcements, notifications) · **Insights** (reports). Items filter against the static permission catalog — which works offline by design (ADR-5); teachers land on `/portal` with the portal variant of the tree (own classes, attendance, tests, marks, salary slips); receptionists see Finance + People + attendance entries only. Offline, `offlineCapable: false` items render disabled with a subtle “online” badge rather than disappearing — discoverability without dead clicks.

**Topbar** (left→right): sidebar toggle · breadcrumbs · spacer · global search button (opens cmdk) · `<SyncBadge>` · notifications bell · theme toggle · profile menu (institute name, role, PIN lock, logout). **Super admin:** in `(platform)` the topbar carries the **institute switcher**; entering an institute starts *audited impersonation* (ADR-2) and the entire tenant UI renders under a persistent amber banner — “Acting as Admin of {institute} · ends {t} · [Stop]” — the banner is not dismissible and doubles as the switcher while impersonating.

### 10.2 Responsive strategy

Tailwind v4 default breakpoints (`sm 640 / md 768 / lg 1024 / xl 1280`), mobile-first. Reality of the deployment: receptionists on cheap Android phones/tablets, admins on desktop. Policy: `< lg` the sidebar becomes a `<Sheet>` drawer; `< md` the three *field-primary* workflows — attendance marking, fee collection, student search — switch from table to card-list layouts (a Tier-2 `data-table` render mode, not separate screens); dialogs become full-screen sheets `< md`. Reports, question bank, and the platform console are desktop-first and merely not-broken on mobile. Touch targets ≥ 44 px on field-primary screens.

### 10.3 Print stylesheets

Printing is a first-class output (receipts, papers, report cards, reports):

- **Dedicated print routes**, not print-the-app: `fees/receipts/[id]/print`, `question-bank/papers/[id]/print`, `marks/report-cards/[studentId]/print`, `reports/[report]/print` — minimal semantic HTML in a bare `print-layout.tsx`, no app chrome, `window.print()` on load, closing back to the referrer. Receipt print works offline (Class B, renders from the mirror, shows `PRV-…` + QR + the provisional footer per sync spec §6); papers/report cards are online (Class A) and also exportable as server PDF via `/api/v1/exports` for archival — browser print for immediacy, server PDF for fidelity.
- Formats: receipts target **80 mm thermal** with an A5 fallback (`@page { size: 80mm auto; margin: 4mm }` vs `@page :first`-selected A5 via a `?format=` param); papers/report cards target A4 with `@page` margins, `break-inside: avoid` on question blocks, and answer-key pages forced to a new sheet.
- Global `print:` utilities hide chrome if a user prints an app screen anyway (`aside, header { display:none }`, content full-width, `.dark` forced light for ink).

---

## 11. Accessibility — WCAG 2.1 AA commitments

Radix (via shadcn) supplies correct dialog/menu/tab semantics, focus trapping, and focus return; that covers the hard 20%. The checklist below is the commitment we test against (CI: `eslint-plugin-jsx-a11y` + axe checks in Playwright smoke flows; manual: keyboard-only pass per module before release).

| # | Commitment | Mechanism |
|---|---|---|
| 1 | Contrast ≥ 4.5:1 text, 3:1 UI/graphics, both themes | Token pairs in §3.2 verified in CI (contrast lint over `globals.css`); status colors get icon/text redundancy — never color-only (attendance chips carry letters P/A/L/Lv/H) |
| 2 | Full keyboard operability | All interactivity via Tier-1/2 components (real `button`/`a`); data-table rows: roving tabindex, Enter opens; attendance grid: arrow-key cell navigation; no `div onClick` (lint) |
| 3 | Visible focus | `:focus-visible` ring token on every interactive element; never `outline: none` without replacement |
| 4 | Dialog/sheet focus management | Radix: trap, initial focus on first field (or least-destructive action in confirms), Esc close, focus return to trigger; destructive confirms are `alert-dialog` (focus on Cancel) |
| 5 | Skip link + landmarks | “Skip to content” first-tab; single `main`, `nav` labelled, `header`; one `h1` per page via `<PageHeader>` |
| 6 | Forms | Programmatic label association, `aria-invalid` + `aria-describedby` error binding (shadcn `form.tsx`), grouped radios/checkboxes in `fieldset/legend`, errors announced via the message region |
| 7 | Live regions | `<SyncBadge>` state transitions and toast container announce `aria-live="polite"`; row-level sync errors are focusable chips, not color changes |
| 8 | Tables | `th scope`, caption or labelled region, sort state via `aria-sort`; **virtualized lists** expose `aria-rowcount`/`aria-rowindex` and keep keyboard scrolling functional (virtualizer scrolls focused row into view) |
| 9 | Reduced motion | `prefers-reduced-motion` disables chart animations, drawer transitions, skeleton shimmer |
| 10 | Zoom & reflow | Layouts survive 200% zoom / 320 px width (the `< md` card modes double as reflow compliance) |
| 11 | Language | `lang="en"` root; `lang="ur"` on Urdu-script spans (names, announcement bodies) so screen readers switch voices |
| 12 | Charts | Every chart paired with an accessible data table (visually-hidden toggle “View as table”) — also the print/export fallback |

---

## Package decision summary

| Concern | Package (exact) | Rejected alternative |
|---|---|---|
| Primitives | `shadcn` CLI + `radix-ui`, `class-variance-authority`, `tailwind-merge`, `clsx`, `lucide-react` | MUI/AntD (theme lock-in, bundle, RSC friction) |
| Theme | `next-themes` | hand-rolled class toggling (FOUC handling is solved code) |
| Forms | `react-hook-form`, `@hookform/resolvers`, `zod` | Formik (re-render model, weaker TS) |
| Server state | `@tanstack/react-query` (+ eslint plugin) | SWR (weaker mutation/invalidations story) |
| Local-first reads | `dexie`, `dexie-react-hooks` | ratified by sync spec |
| Tables/virtual | `@tanstack/react-table`, `@tanstack/react-virtual` | AG Grid (license/bundle for our needs) |
| Charts | `recharts` (shadcn chart wrapper) | visx (more control, far more code), Chart.js (canvas a11y) |
| URL state | `nuqs` | hand-rolled `useSearchParams` plumbing |
| UI store | `zustand` (single store, §6.3) | Redux (ceremony), Context (shell re-renders) |
| Palette / toast | `cmdk` / `sonner` | — |
| Dates (UI) | `date-fns` v4 | Moment (dead), Luxon (heavier, no tree-shaking need) |

---

## Open questions

1. **Urdu localization timeline.** §4 buys RTL *readiness* (logical properties, font token, `lang` spans). If full Urdu UI is a v1.x commercial requirement, we should adopt a message-catalog library (e.g. `next-intl`) before module 5 lands — retrofitting extraction across 15 modules is the expensive part, not the RTL CSS. Owner call needed on timeline.
2. **Thermal receipt printing fidelity.** Browser `window.print()` to 80 mm thermal printers works but drivers vary wildly in Pakistan's market (generic ESC/POS clones). If pilot feedback shows cut-off receipts, the escalation path is a QZ Tray (or WebUSB ESC/POS) integration — non-trivial, so we want the decision signal early from the pilot institute.
3. **Command palette ambition.** v1 scope (§8.3) is navigation + student search + quick actions. Argument-taking commands (“collect 3500 from Ali Raza”) would be a genuinely differentiating receptionist speed feature but needs fuzzy entity resolution UX; park until the palette has usage data.
4. **Dashboard widget configurability.** The role-aware widget sets are fixed in v1 (per ADR-5 matrix). If admins ask to hide/reorder widgets, we'd add a per-user layout preference — trivially a `ui-store` extension, but it multiplies the §9 states test matrix, so it stays out until asked for.
5. **Recharts bundle weight.** Lazy-loading (§8.1) keeps it off the shell path, but if the dashboard's interactive-ready metric suffers on low-end Android, the contained fallback is swapping the five wrappers in `src/components/charts/` to a lighter renderer — contracts in `types.ts` are renderer-agnostic by design.
6. **`api/v1` sub-route inventory.** This doc assumes GET Route Handlers under `/api/v1/dashboard/*` and `/api/v1/notifications` for Class-C widgets and the inbox (consistent with the brief's “Route Handlers + React Query” guidance). The API architecture doc owns the authoritative route inventory and should ratify these names; foundations' tree comment (`sync/, webhooks/, exports/, auth/`) reads as examples, not a closed set — flagging in case it was intended as exhaustive.
