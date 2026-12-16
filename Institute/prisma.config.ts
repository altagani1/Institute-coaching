import fs from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 no longer auto-loads .env files; load it explicitly so the CLI
// (migrate/validate/studio/db seed) sees DATABASE_URL/DIRECT_URL.
if (fs.existsSync('.env')) {
  process.loadEnvFile('.env');
}

// Migrate/introspection must use the direct (non-pooled) connection
// (02 §16.1); locally both URLs point at the same server.
//
// The datasource block is attached only when a URL is configured: Prisma 7's
// `env()` helper throws at CONFIG LOAD when the variable is missing, which
// would break `prisma generate` (needs no database) on fresh checkouts —
// CI runners and Vercel builds run `npm ci` → postinstall → generate with no
// .env present. Connecting commands (migrate/studio/seed) still fail with
// Prisma's own missing-datasource error when the env vars are absent.
const datasourceUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;

export default defineConfig({
  // Multi-file schema folder (02 §15.1) — one .prisma file per domain.
  schema: 'prisma/schema',
  ...(datasourceUrl ? { datasource: { url: datasourceUrl } } : {}),
  migrations: {
    path: 'prisma/migrations',
    // Prisma 7 seed wiring lives here, not in package.json#prisma (amends
    // 02 §17.3). NOTE: Prisma 7 does NOT auto-seed on `migrate reset`/
    // `migrate dev` — run `npm run db:seed` explicitly after a reset.
    seed: 'tsx prisma/seed/index.ts',
  },
});
