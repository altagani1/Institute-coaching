import { expect, test } from "@playwright/test";

import { ADMIN_STATE, expectSynced } from "./support";

/**
 * Admission wizard (07 §3.2): complete all four steps with a unique
 * (timestamped) student, expect the offline-first provisional reference,
 * then the SERVER-allocated `ADM-…` number once the queue drains, and the
 * student findable in the list.
 */

test.use({ storageState: ADMIN_STATE });

test("admission wizard: wizard → provisional → official ADM number → list", async ({
  page,
}) => {
  const ts = Date.now();
  const studentName = `E2E Student ${ts}`;
  const cnic = `9${String(ts).slice(-12)}`; // 13 digits, unique per run
  const phone = `03${String(ts).slice(-9)}`;

  await page.goto("/students/new");

  // ---- Step 1 — Student (waits out the Dexie mirror bootstrap) ------------
  await expect(page.getByLabel("Full name")).toBeVisible({ timeout: 45_000 });
  await page.getByLabel("Full name").fill(studentName);
  await page.getByLabel("Father's name").fill("E2E Father");
  await page.getByLabel("B-Form / CNIC").fill(cnic);
  await page.getByRole("button", { name: "Next", exact: true }).click();

  // ---- Step 2 — Guardians --------------------------------------------------
  await expect(page.getByText("Guardian 1")).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill(`E2E Guardian ${ts}`);
  await page.getByLabel("Phone", { exact: true }).fill(phone);
  await page.getByRole("button", { name: "Next", exact: true }).click();

  // ---- Step 3 — Enrollment -------------------------------------------------
  await page.getByRole("combobox", { name: "Batch" }).click();
  await page.getByRole("option").first().click();
  await page.getByRole("combobox", { name: "Class" }).click();
  await page.getByRole("option", { name: "9th", exact: true }).click();
  await page.getByRole("combobox", { name: "Section" }).click();
  await page.getByRole("option", { name: "A", exact: true }).click();
  await page.getByRole("checkbox", { name: "Mathematics" }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();

  // ---- Step 4 — Review & save ----------------------------------------------
  await expect(page.getByText("Review & save")).toBeVisible();
  await page.getByRole("button", { name: "Admit student" }).click();

  // Success card with the provisional reference (offline-first capture).
  await expect(page.getByText(`${studentName} admitted`)).toBeVisible();
  await expect(page.getByText(/PRV-/).first()).toBeVisible();

  // ---- Profile: official admission number replaces the provisional --------
  await page.getByRole("button", { name: "Open profile" }).click();
  await expect(page.getByRole("heading", { name: studentName })).toBeVisible({
    timeout: 20_000,
  });
  await expectSynced(page);
  // Server-allocated ADM-… (never PRV-, never "(provisional)").
  await expect(page.getByText(/Admission # ADM-\d+/)).toBeVisible({
    timeout: 30_000,
  });

  // ---- List shows the new student ------------------------------------------
  await page.goto("/students");
  const search = page.getByRole("searchbox", { name: /^Search name/ });
  await expect(search).toBeVisible({ timeout: 30_000 });
  await search.fill(studentName);
  await expect(
    page.locator("table tbody tr").filter({ hasText: studentName }),
  ).toHaveCount(1, { timeout: 15_000 });
});
