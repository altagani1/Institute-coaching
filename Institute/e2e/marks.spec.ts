import { expect, test } from "@playwright/test";

import { ADMIN_STATE, TEACHER_STATE, expectSynced, pickToday } from "./support";

/**
 * Marks entry (08 §6.3), teacher state: an admin context first creates this
 * run's own test session + Mathematics test for 9th–A (timestamped name —
 * fixture hygiene), then the teacher opens the grid, enters marks for two
 * students and saves ONE batched mutation; chips go pending → synced and the
 * values survive a reload.
 */

test.use({ storageState: TEACHER_STATE });

test("teacher enters marks in a freshly scheduled test", async ({
  page,
  browser,
}) => {
  const sessionName = `E2E Session ${Date.now()}`;

  // ---- admin: schedule the test (test-sessions is an online surface) ------
  const adminContext = await browser.newContext({ storageState: ADMIN_STATE });
  const admin = await adminContext.newPage();
  await admin.goto("/test-sessions");
  await admin.getByRole("button", { name: "New session" }).click();
  const sessionDialog = admin.getByRole("dialog");
  await sessionDialog.getByLabel("Name").fill(sessionName);
  await pickToday(admin, sessionDialog.getByRole("button", { name: "Starts" }));
  await pickToday(admin, sessionDialog.getByRole("button", { name: "Ends" }));
  await sessionDialog.getByRole("button", { name: "Create session" }).click();
  await admin.waitForURL(/\/test-sessions\/.+/, { timeout: 20_000 });

  await admin.getByRole("button", { name: "Add test" }).click();
  const testDialog = admin.getByRole("dialog");
  await testDialog.getByRole("combobox", { name: "Class" }).click();
  await admin.getByRole("option", { name: "9th", exact: true }).click();
  await testDialog.getByRole("combobox", { name: "Section" }).click();
  await admin.getByRole("option", { name: "A", exact: true }).click();
  await testDialog.getByRole("combobox", { name: "Subject" }).click();
  await admin.getByRole("option", { name: "Mathematics", exact: true }).click();
  await pickToday(admin, testDialog.getByRole("button", { name: "Date" }));
  await testDialog.getByRole("button", { name: "Add test" }).click();
  await expect(admin.getByText("Test scheduled")).toBeVisible({ timeout: 20_000 });
  await adminContext.close();

  // ---- teacher: open the grid (fresh mirror bootstraps the new test) ------
  await page.goto("/marks");
  const sessionPicker = page.getByRole("combobox").nth(0);
  await expect(sessionPicker).toBeVisible({ timeout: 45_000 });
  await sessionPicker.click();
  await page.getByRole("option", { name: sessionName }).click();
  await expect(page.getByRole("combobox").nth(1)).toContainText("Mathematics", {
    timeout: 15_000,
  });

  const rows = page.locator("table tbody tr");
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  await rows.nth(0).getByRole("textbox").fill("78");
  await rows.nth(1).getByRole("textbox").fill("65");
  await page.getByRole("button", { name: /Save \d+ change/ }).click();
  await expect(page.getByText(/Saved 2 mark/)).toBeVisible({ timeout: 15_000 });

  // Per-cell chips ride the outbox: pending ("Saving") drains to NOTHING
  // (the chip renders only while unsynced), and the pill returns to Synced.
  await expect(page.getByText("Saving")).toHaveCount(0, { timeout: 45_000 });
  await expectSynced(page);

  // Round-trip: the entered marks survive a reload (mirror re-read).
  await page.reload();
  await expect(rows.first()).toBeVisible({ timeout: 45_000 });
  await expect(rows.nth(0).getByRole("textbox")).toHaveValue("78");
  await expect(rows.nth(1).getByRole("textbox")).toHaveValue("65");
});
