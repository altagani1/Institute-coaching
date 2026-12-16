import { expect, test, type Locator, type Page } from "@playwright/test";

import { ADMIN_STATE, expectSynced, presentRows } from "./support";

/**
 * The attendance register (07 §5.2): open today's default group, mark one
 * student absent and one late, save, reload — statuses persist (server
 * round-trip through the sync engine, then re-read from the mirror).
 */

test.use({ storageState: ADMIN_STATE });

function rows(page: Page): Locator {
  return page
    .getByRole("listbox", { name: "Attendance register" })
    .getByRole("option");
}

async function rowStudentName(row: Locator): Promise<string> {
  const label = await row
    .getByRole("button", { name: /tap to change$/ })
    .getAttribute("aria-label");
  // "{name}: {status} — tap to change"
  return (label ?? "").split(":")[0]?.trim() ?? "";
}

test("register: mark absent + late, save, reload, persisted", async ({ page }) => {
  await page.goto("/attendance");
  await expect(rows(page).first()).toBeVisible({ timeout: 45_000 });

  // Two students that are currently plain-present (keeps the sheet dirty
  // even when a previous run already saved exceptions on this date).
  const [first, second] = await presentRows(page, 2);
  const absentName = await rowStudentName(first!);
  const lateName = await rowStudentName(second!);

  await first!.getByRole("button", { name: `Mark ${absentName} absent` }).click();
  await second!.getByRole("button", { name: `Mark ${lateName} late` }).click();

  await page.getByRole("button", { name: /Save (attendance|changes)/ }).click();
  await expect(page.getByText(/Attendance saved/)).toBeVisible();

  // Round-trip: queue drains, then a fresh load re-reads the mirror.
  await expectSynced(page);
  await page.reload();
  await expect(rows(page).first()).toBeVisible({ timeout: 45_000 });

  await expect(
    page.getByRole("button", { name: `Mark ${absentName} absent` }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: `Mark ${lateName} late` }),
  ).toHaveAttribute("aria-pressed", "true");
});
