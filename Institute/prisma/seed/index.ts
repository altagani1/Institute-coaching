/**
 * Seed dispatcher (02 §15.1/§17) — wired via prisma.config.ts
 * `migrations.seed = "tsx prisma/seed/index.ts"`.
 *
 * SEED_TARGET=system → platform bootstrap only (production/CI path)
 * SEED_TARGET=demo   → demo institute only
 * unset              → system + demo (local dev / `prisma migrate reset`)
 */
import { createDb } from './lib';
import { seedDemo } from './demo';
import { seedSystem } from './system';

async function main(): Promise<void> {
  const target = process.env.SEED_TARGET ?? 'all';
  if (!['system', 'demo', 'all'].includes(target)) {
    throw new Error(`Unknown SEED_TARGET '${target}' (expected system | demo)`);
  }

  const sql = createDb();
  try {
    if (target === 'system' || target === 'all') {
      await seedSystem(sql);
    }
    if (target === 'demo' || target === 'all') {
      await seedDemo(sql);
    }
  } finally {
    await sql.end();
  }
}

main().catch((error: unknown) => {
  console.error('[seed] failed:', error);
  process.exitCode = 1;
});
