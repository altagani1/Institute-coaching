# Minimal deployment: Supabase + Web Push

This is the intentionally small initial deployment path. It keeps the ERP application features while configuring only Supabase (PostgreSQL and Storage) and browser/PWA Web Push.

## Required configuration

Use the root `.env.example` as the source of truth. Required values include `DATABASE_URL`, `DIRECT_URL`, `AUTH_SECRET`, `AUTH_URL`, `NEXT_PUBLIC_APP_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, all three VAPID values, and `CRON_SECRET`.

Generate secrets independently:

```bash
openssl rand -base64 32   # AUTH_SECRET
openssl rand -base64 32   # CRON_SECRET
npx web-push generate-vapid-keys
```

Never commit `.env`, expose `SUPABASE_SERVICE_ROLE_KEY`, or expose `VAPID_PRIVATE_KEY` to browser code.

## Supabase notes

- `DATABASE_URL` uses Supavisor transaction pooling on port 6543 with the parameters in `.env.example`.
- `DIRECT_URL` uses the direct/session connection on port 5432 for migrations.
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are used for server-side object storage.

Run migrations using `DIRECT_URL` before deploying the application.

## Push notes

The application sends Web Push using the VAPID key pair. A browser must support Push API/Service Workers, the site must be served over HTTPS (localhost is the development exception), the user must grant notification permission, and the client must successfully save a push subscription. VAPID keys alone do not create subscriptions or automatically send every notification type.

## Not enabled in this minimal profile

Upstash/QStash, Anthropic AI, and real SMS are not configured. The application code is retained. In-process fallbacks are suitable for local/single-instance testing, not a horizontally scaled production deployment. Without an external scheduler, recurring cron jobs will not execute automatically; `CRON_SECRET` remains required to protect their endpoints.
