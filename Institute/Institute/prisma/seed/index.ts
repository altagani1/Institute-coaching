/**
 * Seed dispatcher (02 §15.1/§17) — wired via prisma.config.ts
 * `migrations.seed = "tsx prisma/seed/index.ts"`.
 *
 * SEED_TARGET=system       → platform bootstrap only (production/CI path)
 * SEED_TARGET=demo         → demo institute only
 * SEED_TARGET=cleanup-demo → remove the synthetic demo institute and data
 * unset                    → system + demo (local dev / `prisma migrate reset`)
 */
import { createDb } from './lib';
import { deleteDemoInstitute, seedDemo } from './demo';
import { seedSystem } from './system';

async function main(): Promise<void> {
  const target = process.env.SEED_TARGET ?? 'all';
  if (!['system', 'demo', 'cleanup-demo', 'all'].includes(target)) {
    throw new Error(
      `Unknown SEED_TARGET '${target}' (expected system | demo | cleanup-demo | all)`,
    );
  }

  const sql = createDb();
  try {
    if (target === 'system' || target === 'all') {
      await seedSystem(sql);
    }
    if (target === 'demo' || target === 'all') {
      await seedDemo(sql);
    }
    if (target === 'cleanup-demo') {
      await deleteDemoInstitute(sql);
    }
  } finally {
    await sql.end();
  }
}

main().catch((error: unknown) => {
  console.error('[seed] failed:', error);
  process.exitCode = 1;
});
