# Deferred seams — release census (Stage H)

Every `TODO(stage…)` marker remaining in `src/` at release time is listed
here, together with the four seams that were deliberately designed as
plug-points but carry no marker. Anything NOT in this table is a bug —
`grep -rn "TODO(stage" src/` is the census command and CI reviewers should
re-run it whenever this file is touched.

Last verified: 2026-07-27 (`grep -rn "TODO(stage" src/` → 8 hits, all below).

## 1. Named product seams (designed plug-points)

| Seam | Where | Status / activation procedure |
| --- | --- | --- |
| **Crypto-at-rest (PIN-wrapped mirror fields)** | `src/offline/session-cache.ts` (`TODO(stage-later, roadmap 47)`), UI stub in `src/components/layout/user-menu.tsx` (`TODO(stage-C)` — disabled "Lock with PIN" item) | 05 §10 / sync-decision §7 / roadmap 47. AES-GCM-256 per-field crypto for CNIC/B-Form, guardian phones, salary fields in mirror rows + outbox args; data key per (device, user), PBKDF2(310k) PIN KEK + server recovery wrap. Ship gate for the "shared front-desk device" tier, not for launch. |
| **SMS provider driver** | `src/server/services/notifications/channels/sms/driver.ts` + `deliver.ts` (procedure documented in-file) | `SMS_DRIVER=log` ships. Real adapter = one driver file + one import line + extend the `SMS_DRIVER` enum in `src/lib/env.ts`. Delivery state machine, retries, GSM-7/UCS-2 segmentation already tested against the LOG driver. |
| **Urdu PDF shaping** | `src/server/pdf/fonts.ts` (procedure documented in-file) | Receipts/report cards render Urdu-safe ASCII today. Activation: drop `NotoNastaliqUrdu-Regular.ttf` into `src/server/pdf/assets/`, register per the fonts.ts steps, pass the golden-sample visual check. |
| **QStash production queue** | `src/server/jobs/ai-monthly-batch.ts`, `ai-batch-poll.ts`, `src/server/http/create-route.ts` (signature verification) | Works locally without QStash (loopback caveat — QStash cannot POST to localhost; see `.env.example`). Production: set `QSTASH_TOKEN` + signing keys; vercel.json crons already call the routes with `CRON_SECRET` bearer. |

## 2. Remaining `TODO(stage…)` markers (deferred hardening, documented here)

| # | Marker | Seam it references | Why deferred |
| --- | --- | --- | --- |
| 1 | `src/app/error.tsx:15` — `TODO(stage-B)` report via observability pipeline | ADR-9 client-error reporting | Global error boundary logs to console; server-side request logging (pino + request-id) is complete. A client→server error-report endpoint is post-launch observability, not correctness. |
| 2 | `src/features/platform/actions.ts` — `TODO(stage-C)` Redis sid denylist on admin password reset | 04 §1.5 revocation | Revocation binds at next rotation, ≤ 15 min — the bound 04 §1.5 documents as acceptable. Instant revocation needs the Redis denylist pipeline (requires Upstash in every env; dev fallback is in-process). Same seam as #3. |
| 3 | `src/server/auth/actions.ts` — `TODO(stage-B integrator)` deny:sid entries on self password change | 04 §1.5 revocation | Same ≤ 15-min rotation bound as #2; DB-side `revokedAt` is already written in the same transaction. |
| 4 | `src/components/command-palette.tsx` — `TODO(stage-B)` permission-filter items | ADR-5 catalog | Palette items route to pages that each enforce their own guard (layout `forbidden()` + DAL re-check); filtering is UX polish. |
| 5 | `src/components/command-palette.tsx` — `TODO(stage-C)` mark online-only items offline | 06 §10.1 | Offline navigation already falls back to the SW shell explainer with links to offline-capable areas; in-palette badging is polish on top of a safe default. |
| 6 | `src/components/layout/app-sidebar.tsx` — `TODO(stage-C)` disable `offlineCapable:false` items with "online" badge | 06 §10.1 | Same as #5 — the offline shell route-map renders the right screen or explainer either way. |
| 7 | `src/components/layout/user-menu.tsx` — `TODO(stage-C)` PIN lock item (disabled) | sync-decision §7 / crypto-at-rest seam above | UI half of the crypto-at-rest seam; ships visibly disabled so the affordance is discoverable. |
| 8 | `src/offline/session-cache.ts` — `TODO(stage-later, roadmap 47)` PIN-wrapped AES-GCM | 05 §10 crypto-at-rest seam above | See seam table. |

## 3. Resolved at release verification

- `src/app/providers.tsx` — stale `TODO(stage-B)` ("use the shared
  error-taxonomy helper once ErrorEnvelope lands"): the helper landed in
  Stage B; the local prefix duplication was replaced with
  `isRetryableCode` from `src/lib/errors.ts` during final verification.

## 4. Related watch-items (not TODOs)

- **Dependency audit** — see `dependency-audit.md` (same directory): 0 direct
  vulnerable deps; sharp-via-next is the only finding with runtime surface,
  bounded by `images.remotePatterns: []`.
- **`form.watch` under React Compiler** — 5 eslint
  `react-hooks/incompatible-library` warnings remain in form dialogs
  (`class-form-dialog`, `test-form-dialog`, …). The same pattern caused a
  real prod-build bug in the admission wizard (fixed in Stage H by moving to
  `useWatch`); sweep the remaining dialogs the next time any of them is
  touched.
- **`shadcn` in `dependencies`** — codegen CLI, should move to
  `devDependencies` (deferred during Stage H to avoid a package.json
  collision between parallel workstreams).
