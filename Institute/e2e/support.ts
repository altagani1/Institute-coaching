import path from "node:path";

import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Shared E2E helpers. Locators lean on roles/labels the app already exposes
 * (accessible names double as the test contract — 06 §11); `data-testid`
 * only where the fees feature already ships one.
 */

/* ----------------------------- credentials ------------------------------- */
// prisma/seed/demo.ts — deterministic demo institute (faker seed 42).
export const ADMIN = { email: "admin@alfalah.test", password: "Demo!Pass123" };
export const TEACHER = {
  email: "khalid.mehmood@alfalah.test",
  password: "Demo!Pass123",
};

export const AUTH_DIR = path.join(__dirname, ".auth");
export const ADMIN_STATE = path.join(AUTH_DIR, "admin.json");
export const TEACHER_STATE = path.join(AUTH_DIR, "teacher.json");

/* -------------------------------- login ---------------------------------- */

export async function loginViaUi(
  page: Page,
  creds: { email: string; password: string },
  landing: string | RegExp,
): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(creds.email);
  await page.getByLabel("Password").fill(creds.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(landing, { timeout: 20_000 });
}

/* ------------------------------ sync status ------------------------------ */

/** The topbar sync pill (aria-label = "Sync status: {label}"). */
export function syncPill(page: Page): Locator {
  return page.getByRole("button", { name: /^Sync status:/ });
}

/** Wait until the queue drains and the pill reads "Synced …". */
export async function expectSynced(page: Page, timeout = 45_000): Promise<void> {
  await expect(syncPill(page)).toHaveAccessibleName(/^Sync status: Synced/, {
    timeout,
  });
}

/* ------------------------------- comboboxes ------------------------------ */

/**
 * Pick an option in the shared ComboBox (button role="combobox" named by its
 * form label, options in a cmdk listbox).
 */
export async function pickCombo(
  page: Page,
  trigger: Locator,
  option: string | RegExp,
): Promise<void> {
  await trigger.click();
  await page
    .getByRole("option", {
      name: option,
      ...(typeof option === "string" ? { exact: true } : {}),
    })
    .first()
    .click();
}

/** Pick today in an open react-day-picker popover (DatePicker component). */
export async function pickToday(page: Page, trigger: Locator): Promise<void> {
  await trigger.click();
  // `.last()` — a previously-selected calendar can still be mounted while
  // its popover animates out; the newest one is the open picker.
  await page.locator("[data-today] button").last().click();
}

/* ---------------------------- attendance rows ---------------------------- */

/**
 * First `count` register rows currently showing plain "present" — marking
 * those keeps the sheet dirty (saveable) run after run without a reseed.
 */
export async function presentRows(page: Page, count: number): Promise<Locator[]> {
  const all = page
    .getByRole("listbox", { name: "Attendance register" })
    .getByRole("option");
  const total = await all.count();
  const picked: Locator[] = [];
  for (let i = 0; i < total && picked.length < count; i++) {
    const row = all.nth(i);
    const absentPressed = await row
      .getByRole("button", { name: /^Mark .* absent$/ })
      .getAttribute("aria-pressed");
    const latePressed = await row
      .getByRole("button", { name: /^Mark .* late$/ })
      .getAttribute("aria-pressed");
    if (absentPressed !== "true" && latePressed !== "true") picked.push(row);
  }
  expect(picked.length).toBe(count);
  return picked;
}

/* ------------------------------ fees fixtures ---------------------------- */

/**
 * Read a current defaulter's student name from the dues tab (seed: 44 unpaid
 * July invoices). `nth` lets parallel specs pick disjoint students.
 */
export async function findDefaulterName(page: Page, nth: number): Promise<string> {
  await page.goto("/fees?tab=dues&defaulters=true");
  const row = page.locator("table tbody tr").nth(nth);
  await expect(row).toBeVisible({ timeout: 30_000 });
  const name = await row.locator("td").nth(1).locator("span").first().innerText();
  expect(name.trim().length).toBeGreaterThan(1);
  return name.trim();
}

/**
 * Collect-tab student search: type a query, select the first match.
 * Resolves once the payment form (amount field) is visible.
 */
export async function selectStudentForCollection(
  page: Page,
  query: string,
): Promise<void> {
  const search = page.getByRole("combobox", { name: "Search student" });
  await expect(search).toBeVisible({ timeout: 30_000 });
  await search.fill(query);
  await page.getByRole("option").first().click();
  await expect(page.getByLabel("Amount received")).toBeVisible({
    timeout: 15_000,
  });
}
