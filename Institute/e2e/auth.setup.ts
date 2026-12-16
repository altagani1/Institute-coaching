import { mkdirSync } from "node:fs";

import { test as setup } from "@playwright/test";

import {
  ADMIN,
  ADMIN_STATE,
  AUTH_DIR,
  TEACHER,
  TEACHER_STATE,
  expectSynced,
  loginViaUi,
} from "./support";

/**
 * Auth states for the suites: sign in through the REAL login page UI (not an
 * API shortcut) once per run for (a) the institute admin and (b) a teacher,
 * then persist the storage states under `e2e/.auth/` (gitignored).
 *
 * COOKIES ONLY — deliberately no IndexedDB snapshot. The sync protocol keys
 * push idempotency on a per-DEVICE monotonic mutationId watermark, so every
 * browser context must mint its own device (a snapshot-shared device makes
 * parallel contexts' pushes replay as dedupe hits and swallows their acks).
 * Each spec context therefore registers + bootstraps afresh; this setup
 * additionally proves the full register→bootstrap pipeline once per role by
 * waiting for the pill to reach "Synced".
 */

// First-ever bootstrap streams 39 mirror tables — give it room on cold runs.
setup.setTimeout(180_000);

setup.beforeAll(() => {
  mkdirSync(AUTH_DIR, { recursive: true });
});

setup("authenticate: institute admin", async ({ page }) => {
  await loginViaUi(page, ADMIN, /\/dashboard/);
  // Land on an offline-capable screen and wait out the full mirror bootstrap.
  await page.goto("/students");
  await expectSynced(page, 120_000);
  await page.context().storageState({ path: ADMIN_STATE });
});

setup("authenticate: teacher", async ({ page }) => {
  await loginViaUi(page, TEACHER, /\/portal/);
  await expectSynced(page, 120_000);
  await page.context().storageState({ path: TEACHER_STATE });
});
