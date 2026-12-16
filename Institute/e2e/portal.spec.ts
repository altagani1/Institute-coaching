import { expect, test } from "@playwright/test";

import { TEACHER_STATE } from "./support";

/**
 * Teacher surface (07 §7, ADR-5): the portal home renders the today strip,
 * the sidebar exposes NO Fees item, and a direct `/fees` hit renders the
 * forbidden page (the real check — nav hiding is UX only).
 */

test.use({ storageState: TEACHER_STATE });

test("teacher portal: today strip, no Fees nav", async ({ page }) => {
  await page.goto("/portal");
  await expect(page.getByText(/^Today ·/)).toBeVisible({ timeout: 45_000 });

  // Teacher nav centres on the portal; Fees requires fees:read (teachers: none).
  const nav = page.getByRole("navigation").first();
  await expect(nav.getByRole("link", { name: "Portal home" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Fees" })).toHaveCount(0);
});

test("teacher direct /fees navigation renders the forbidden page", async ({
  page,
}) => {
  await page.goto("/fees");
  await expect(
    page.getByText("You don't have access to this page"),
  ).toBeVisible({ timeout: 20_000 });
});
