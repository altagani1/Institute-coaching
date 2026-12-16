/**
 * System seed (02 §17.1) — platform bootstrap. Runs in every environment,
 * idempotent (keyed upserts on natural keys), nothing tenant-scoped.
 *
 * - One platform super_admin user (email altaganiofficial@gmail.com; password
 *   from the required SEED_SUPER_ADMIN_PASSWORD environment variable).
 * - Number-sequence kinds/prefixes are per-institute rows (02 §6.8) owned by
 *   the provisioning service (DEFAULT_SEQUENCE_KINDS in
 *   src/server/services/platform/provision-institute.ts) — nothing
 *   platform-global to insert here.
 * - No template rows: system notification templates live in code (09 §2.2).
 */
import { hashPassword } from "../../src/server/services/platform/provision-institute";
import { newId, requireEnv, type Sql } from "./lib";

export const SUPER_ADMIN_EMAIL = "altaganiofficial@gmail.com";

// argon2id (04 §1.1) parameters are single-sourced in the provisioning
// service (imported directly, not via the server-only barrel — seeds run
// under tsx); re-exported so other seed modules share the same hashing.
export { hashPassword };

export async function seedSystem(sql: Sql): Promise<void> {
  const password = requireEnv("SEED_SUPER_ADMIN_PASSWORD");
  const passwordHash = await hashPassword(password);
  const now = new Date();

  await sql.begin(async (tx) => {
    await tx`
      UPDATE sessions
      SET revoked_at = ${now}, revoke_reason = 'super_admin_rotation'
      WHERE revoked_at IS NULL
        AND user_id IN (
          SELECT id FROM users
          WHERE role = 'super_admin' AND institute_id IS NULL
            AND email <> ${SUPER_ADMIN_EMAIL} AND deleted_at IS NULL
        )
    `;

    await tx`
      UPDATE users
      SET deleted_at = ${now}, updated_at = ${now}, version = version + 1
      WHERE role = 'super_admin' AND institute_id IS NULL
        AND email <> ${SUPER_ADMIN_EMAIL} AND deleted_at IS NULL
    `;

    await tx`
      UPDATE sessions
      SET revoked_at = ${now}, revoke_reason = 'super_admin_credentials_rotated'
      WHERE revoked_at IS NULL
        AND user_id IN (
          SELECT id FROM users
          WHERE email = ${SUPER_ADMIN_EMAIL} AND deleted_at IS NULL
        )
    `;

    await tx`
      INSERT INTO users (id, institute_id, role, email, password_hash, must_change_password,
                         full_name, status, created_at, updated_at, version)
      VALUES (${newId()}, NULL, 'super_admin', ${SUPER_ADMIN_EMAIL}, ${passwordHash}, true,
              'Platform Administrator', 'active', ${now}, ${now}, 1)
      ON CONFLICT (email) WHERE deleted_at IS NULL
      DO UPDATE SET institute_id = NULL, role = 'super_admin',
                    password_hash = EXCLUDED.password_hash,
                    must_change_password = true, status = 'active',
                    full_name = EXCLUDED.full_name, updated_at = ${now},
                    version = users.version + 1
    `;
  });

  console.log(`[seed:system] super_admin upserted (${SUPER_ADMIN_EMAIL})`);
}
