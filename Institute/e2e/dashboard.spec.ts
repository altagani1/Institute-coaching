import { expect, test } from "@playwright/test";

import { ADMIN_STATE } from "./support";

/**
 * Admin dashboard (07 §6): the collection stat renders a real Rs value
 * (seeded July payments) alongside the expected widget headings.
 */

test.use({ storageState: ADMIN_STATE });

test("admin dashboard shows the collection stat and widget headings", async ({
  page,
}) => {
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  // Widget headings (role-aware admin grid). `.first()` — a widget title can
  // appear in both the server widget and its offline-fallback boundary.
  await expect(page.getByText("Monthly collection").first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Total students").first()).toBeVisible();
  await expect(page.getByText("Pending fees").first()).toBeVisible();
  await expect(page.getByText("Monthly expenses").first()).toBeVisible();

  // The collection widget carries an actual PKR amount.
  const collection = page
    .locator('[data-slot="card"]')
    .filter({ hasText: "Monthly collection" })
    .first();
  await expect(collection.getByText(/Rs\s?[\d,]+/).first()).toBeVisible({
    timeout: 30_000,
  });
});
