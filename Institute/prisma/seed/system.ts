/**
 * System seed (02 §17.1) — platform bootstrap. Runs in every environment,
 * idempotent (keyed upserts on natural keys), nothing tenant-scoped.
 *
 * - One platform super_admin user (email admin@platform.local; password from
 *   SEED_SUPER_ADMIN_PASSWORD or the documented dev default).
 * - Number-sequence kinds/prefixes are per-institute rows (02 §6.8) owned by
 *   the provisioning service (DEFAULT_SEQUENCE_KINDS in
 *   src/server/services/platform/provision-institute.ts) — nothing
 *   platform-global to insert here.
 * - No template rows: system notification templates live in code (09 §2.2).
 */
import { hashPassword } from '../../src/server/services/platform/provision-institute';
import { newId, type Sql } from './lib';

export const SUPER_ADMIN_EMAIL = 'admin@platform.local';

// argon2id (04 §1.1) parameters are single-sourced in the provisioning
// service (imported directly, not via the server-only barrel — seeds run
// under tsx); re-exported so other seed modules share the same hashing.
export { hashPassword };

export async function seedSystem(sql: Sql): Promise<void> {
  const password = process.env.SEED_SUPER_ADMIN_PASSWORD ?? 'ChangeMe!123';
  const passwordHash = await hashPassword(password);
  const now = new Date();

  await sql`
    INSERT INTO users (id, institute_id, role, email, password_hash, must_change_password,
                       full_name, status, created_at, updated_at, version)
    VALUES (${newId()}, NULL, 'super_admin', ${SUPER_ADMIN_EMAIL}, ${passwordHash}, true,
            'Platform Administrator', 'active', ${now}, ${now}, 1)
    ON CONFLICT (email) WHERE deleted_at IS NULL
    DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = ${now}
  `;

  console.log(`[seed:system] super_admin upserted (${SUPER_ADMIN_EMAIL})`);
}
