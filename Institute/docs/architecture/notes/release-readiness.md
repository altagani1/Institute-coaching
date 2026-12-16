# Release readiness — Stage H final verification

Date: 2026-07-27 · Verifier: Stage-H final gate run on the complete tree
(all 8 stages, A–H). Every gate below was executed in order on this tree —
not aggregated from earlier per-stage runs.

## Gate results

| # | Gate | Result | Numbers |
| --- | --- | --- | --- |
| 1 | `npx tsc --noEmit` | PASS | 0 errors |
| 2 | `npx eslint .` | PASS | 0 errors, 5 warnings (`react-hooks/incompatible-library` in form dialogs — see deferred-seams.md §4) |
| 3 | `npx vitest run` (unit) | PASS | **904 / 904** tests, 95 files, 3.8 s |
| 4 | `npm run test:integration` (testcontainers Postgres 16) | PASS | **213 / 213** tests, 20 files, ~23 s incl. container boot |
| 5 | `npm run db:reset` (docker :5433, consent env) | PASS | 2 migrations + full demo seed (60 students, invoices, payments) |
| 6 | `npm run build` (SW compile + `next build`) | PASS | 18.8 s wall; `public/sw.js` 39,992 B; `/shell` precached at revision `2026.07.27-59e3445`; `/api/v1/sync/` bypass guard verified in bundle; no DB touched |
| 7 | `npx playwright test` vs prod build (full suite incl. `@sw`) | PASS | **18 / 18** in 13.8 s, 0 flaky, 0 retries |
| 8 | Prod curl smoke | PASS | `/manifest.webmanifest` 200 `application/manifest+json`; `/sw.js` 200 `application/javascript`; `/login` 200; `/shell` 200; authed `students-roster` CSV 200 `text/csv` (5.6 kB, BOM+RFC-4180); authed receipt PDF 200 `application/pdf` (22 kB, valid PDF 1.3) |
| 9 | Release audit | PASS | details below |

## Test counts

| Suite | Count | Needs |
| --- | --- | --- |
| Unit (vitest) | 904 | nothing |
| Integration (vitest + testcontainers) | 213 | Docker |
| E2E (Playwright, Chromium) | 18 (2 setup + 16 specs incl. a11y ×4, offline ×2) | Docker Postgres :5433 + prod build |
| **Total** | **1,135** | |

## Release audit detail (gate 9)

- **Commit history**: 19 feature/infra commits on `main` before the two
  Stage-H commits — clean, stage-ordered narrative.
- **Env hygiene**: `git ls-files | grep -E '\.env$'` → empty. Only
  `.env.example` is tracked.
- **Secrets in bundle**: every ≥ 8-char value in local `.env` grepped against
  `.next/static` + `.next/server/app` — only matches were
  `http://localhost:3000` (`AUTH_URL` / `NEXT_PUBLIC_APP_URL`, non-secret,
  public by design). `AUTH_SECRET` and `DATABASE_URL` explicitly verified
  absent from all build output.
- **Ignore rules**: `public/sw.js(.map)`, `e2e/.auth/`, `coverage/`,
  `test-results/` all confirmed git-ignored.
- **TODO census**: `grep -rn "TODO(stage" src/` → 8 markers, every one mapped
  to a documented seam in `deferred-seams.md` (this directory). One stale
  marker (providers.tsx error-taxonomy helper) was fixed during
  verification rather than documented.

## Deferred seams (full detail in `deferred-seams.md`)

1. Crypto-at-rest — PIN-wrapped AES-GCM for sensitive mirror fields (05 §10,
   roadmap 47) + the disabled "Lock with PIN" menu item.
2. SMS provider — `SMS_DRIVER=log` ships; adapter procedure documented in
   `channels/sms/driver.ts`.
3. Urdu PDF shaping — Noto Nastaliq activation steps in
   `src/server/pdf/fonts.ts`.
4. QStash production queue — token + signing keys at deploy; loopback caveat
   in `.env.example`.
5. Redis sid denylist for instant session revocation (≤ 15-min rotation
   bound holds until then, per 04 §1.5).
6. UX polish: command-palette permission filtering / offline badging,
   sidebar offline badges (06 §10.1) — safe defaults already in place.

## Deploy checklist

See **README.md → “Deploy to Vercel”** for the full procedure: env-var table
(pooled `DATABASE_URL` :6543 `?pgbouncer=true…` vs `DIRECT_URL` :5432),
the external cron-job.org scheduler + `CRON_SECRET` (`docs/ops/scheduler.md`
— Vercel Hobby rejects the catalog's sub-daily crons), QStash loopback
caveat,
`MIN_CLIENT_SCHEMA` / `MIN_CLIENT_BUILD` (426 gate) raise procedure, and
`SMS_DRIVER=log` until a provider is contracted. CI (`.github/workflows/
ci.yml`) requires no repository secrets.
