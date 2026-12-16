# Institute-ERP

Management platform for schools, colleges, academies, and training institutes: students, teachers, attendance, examinations, fees, accounting, payroll, and communication in one place. Offline-first PWA: every daily workflow (attendance, fee collection, marks) works without a connection and syncs when it returns.

## Stack

Next.js 16 (App Router, `src/` directory, Cache Components), React 19, TypeScript (strict), Tailwind CSS v4, Prisma 7 + Postgres, Zod 4, Dexie (offline mirror + outbox), Serwist (service worker), Vitest, Playwright.

## Prerequisites

- Node.js 20.9+ (CI runs on 22)
- Docker (local Postgres + integration-test containers)

## Quickstart

```bash
npm ci                # dependencies are pinned — always npm ci, not install
cp .env.example .env  # then set AUTH_SECRET + CRON_SECRET (any non-empty dev values); the rest is optional locally
npm run db:up         # Postgres 16 on localhost:5433 (container: institute-erp-pg)
npm run db:reset      # migrate + seed (demo institute + platform admin)
npm run dev           # http://localhost:3000
```

Seeded demo institute logins (password `Demo!Pass123`, override with
`SEED_DEMO_PASSWORD`):

| Role | Email |
| --- | --- |
| Institute admin | `admin@example.test` |
| Teacher | `khalid.mehmood@example.test` |
| Receptionist | `reception@example.test` |

The demo seed also creates a second teacher, `shazia.parveen@example.test`,
with the same demo password. The separate platform super-admin login is
`altaganiofficial@gmail.com`.
Set `SEED_SUPER_ADMIN_PASSWORD` in the secure environment that runs the seed
before using `npm run db:seed`; there is no default password. The system seed
revokes existing platform super-admin sessions and soft-deletes other platform
super-admin accounts, leaving this account as the sole active platform
super-admin. To seed only the platform account without recreating demo data,
run `SEED_TARGET=system npm run db:seed`.

To permanently remove the synthetic Alfalah demo institute and all rows tied
to it from the configured database, run
`SEED_TARGET=cleanup-demo npm run db:seed`. This is destructive; it does not
recreate demo data. Then run the system seed above to ensure only the requested
platform super-admin remains active.

The platform console can create institute accounts, assign the predefined
admin/teacher/receptionist roles, reset passwords, and deactivate accounts.
Role permissions remain controlled by the fixed application permission matrix;
deactivation preserves account history and revokes sessions.

## Testing

| Suite | Command | Needs |
| --- | --- | --- |
| Unit (Vitest, node + jsdom, fake-indexeddb) | `npm test` | nothing — no DB, no network |
| Integration (Vitest, real migrations + RLS) | `npm run test:integration` | Docker — boots a disposable `postgres:16-alpine` via testcontainers |
| E2E (Playwright, Chromium, SW enabled) | `npx playwright test` | Docker Postgres (`npm run db:up && npm run db:reset`), a production build (`npm run build`), and the app served (`npm run start`) — E2E always runs against a production build, never `next dev` |

CI (`.github/workflows/ci.yml`) runs all three plus a production build on every PR and push to `main`. **No repository secrets are required** — every job runs against local/ephemeral resources (testcontainers Postgres, compose Postgres, throwaway env values). Coverage and Playwright traces are uploaded as artifacts.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` / `build` / `start` | Next.js dev server / production build (includes the service-worker compile) / serve build |
| `npm run lint` / `lint:fix` | ESLint (flat config, incl. architectural boundaries) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` / `test:watch` | Vitest run / watch mode |
| `npm run test:integration` | Testcontainers-backed integration suite |
| `npm run format` | Prettier (with Tailwind class sorting) |
| `npm run db:up` | Start local Postgres via docker compose |
| `npm run db:migrate` / `db:reset` | Prisma migrate dev / reset (destructive) |
| `npm run db:seed` / `db:studio` | Seed database / open Prisma Studio |

## Minimal production setup (Supabase + Web Push)

This project can be configured initially with **Supabase (PostgreSQL + Storage)** and **Web Push (VAPID)** only. The ERP modules are kept intact; optional external integrations such as Upstash, QStash, Anthropic AI, and SMS are not required for the basic setup and are left unconfigured.

### Required environment variables

Copy `.env.example` to `.env` locally and add the same values to your hosting provider's server-side environment settings:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Supabase Supavisor pooler, transaction mode, port 6543; retain the query parameters shown in `.env.example` |
| `DIRECT_URL` | Supabase direct/session connection, port 5432; used for Prisma migrations |
| `AUTH_SECRET` | Auth.js session/security secret; generate with `openssl rand -base64 32` |
| `AUTH_URL` | Deployed HTTPS origin |
| `NEXT_PUBLIC_APP_URL` | Same canonical HTTPS origin; available to the browser |
| `SUPABASE_URL` | Supabase project URL for file storage |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only Supabase service key; never expose as `NEXT_PUBLIC_*` |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | Browser-visible VAPID public key |
| `VAPID_PRIVATE_KEY` | Server-only VAPID private key |
| `VAPID_SUBJECT` | `mailto:` contact identity for Web Push |
| `CRON_SECRET` | Required internal secret protecting scheduled-task endpoints |
| `MIN_CLIENT_SCHEMA`, `MIN_CLIENT_BUILD` | Offline sync compatibility gates; defaults shown in `.env.example` |

`PII_KEY_SECRET` is optional; when omitted, PII encryption falls back to `AUTH_SECRET`.

### Setup

1. Create a Supabase project and copy its pooler URL, direct URL, project URL, and service-role key into the matching environment variables.
2. Generate `AUTH_SECRET` and `CRON_SECRET` separately with `openssl rand -base64 32`.
3. Generate the VAPID pair with `npx web-push generate-vapid-keys`. Put the public key in `NEXT_PUBLIC_VAPID_PUBLIC_KEY` and the private key in `VAPID_PRIVATE_KEY`. Keep the private key secret.
4. Set `AUTH_URL` and `NEXT_PUBLIC_APP_URL` to the deployed HTTPS origin.
5. Run `npx prisma migrate deploy` with `DIRECT_URL` configured, then build and deploy the Next.js app.
6. Test push on an installed/eligible PWA or supported browser after granting notification permission and creating a push subscription.

### What is intentionally not configured

- **Upstash Redis / QStash:** omitted from this minimal setup. The repository has in-process fallbacks, but those are not a substitute for shared distributed rate limits/locks and durable queues on a scaled multi-instance production deployment.
- **Anthropic AI:** AI paper generation remains unavailable until `ANTHROPIC_API_KEY` is added.
- **SMS:** the shipped driver is log-only; no real SMS is sent.
- **External scheduler:** `CRON_SECRET` remains required, but automated recurring jobs (fee reminders, monthly dues, late-fee jobs, etc.) will not run on schedule until a scheduler is configured to call `/api/v1/cron/*` with `Authorization: Bearer <CRON_SECRET>`. You can trigger supported jobs manually in the meantime.

Do not remove these product modules just because their optional providers are not configured. They remain in the codebase and can be enabled later.

## PWA

- **Install:** the app ships a web manifest + icons; Chromium browsers offer "Install app" (desktop) / "Add to Home screen" (Android). Installed or not, offline behavior is identical.
- **Offline:** a Serwist service worker precaches the app shell; Dexie mirrors reference data and queues writes in an outbox. Sync endpoints (`/api/v1/sync/*`) and API responses are **never** cached by the SW — the outbox owns replay.
- **Updates:** each deploy produces a new SW build. Clients get an update toast on the next navigation; accepting activates the new worker, reloads, and clears any sync "upgrade required" (426) block. Details: [`docs/architecture/05-offline-pwa.md`](docs/architecture/05-offline-pwa.md).

## Architecture

The architecture documents in [`docs/architecture/`](docs/architecture/) are **binding** — read `00-foundations.md` first (application shape, multi-tenancy, RBAC, naming, error contract, module list). Key points:

- Modular monolith: vertical feature modules in `src/features/<module>/`, server-only core in `src/server/`, thin routing shells in `src/app/`.
- Module boundaries are enforced by ESLint (`eslint-plugin-boundaries`): features never import each other's internals, and reach `src/server` only through their own `actions.ts` / `queries.ts`.
- `src/proxy.ts` (proxy, formerly middleware) handles request ids and optimistic redirects only; real authorization lives in the DAL.
- This repo runs Next.js 16 — conventions differ from older versions. See `docs/architecture/context/nextjs16-brief.md` and the bundled docs in `node_modules/next/dist/docs/`.
- Dependency-audit posture (what's vulnerable, why it's deferred): [`docs/architecture/notes/dependency-audit.md`](docs/architecture/notes/dependency-audit.md).
