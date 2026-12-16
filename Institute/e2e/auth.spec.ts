import { expect, test } from "@playwright/test";

import { ADMIN, TEACHER, loginViaUi } from "./support";

/**
 * Login flows through the real UI (04 §1.1): generic failure copy (never
 * reveals which field was wrong) and role-home landings (04 §3.1 —
 * admin → /dashboard, teacher → /portal).
 */

// These tests exercise the login page itself — start signed out.
test.use({ storageState: { cookies: [], origins: [] } });

test("wrong password shows a friendly, generic error", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password").fill("definitely-not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(
    page.getByText(/email and password combination didn't work/i),
  ).toBeVisible({ timeout: 15_000 });
  // Still on the login page — no partial sign-in.
  await expect(page).toHaveURL(/\/login/);
});

test("admin lands on the dashboard", async ({ page }) => {
  await loginViaUi(page, ADMIN, /\/dashboard/);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
});

test("teacher lands on the portal", async ({ page }) => {
  await loginViaUi(page, TEACHER, /\/portal/);
  await expect(page.getByText(/^Today ·/)).toBeVisible({ timeout: 30_000 });
});
