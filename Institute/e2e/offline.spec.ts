import { existsSync } from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import {
  ADMIN_STATE,
  expectSynced,
  findDefaulterName,
  presentRows,
  selectStudentForCollection,
  syncPill,
} from "./support";

/**
 * THE FLAGSHIP (12-roadmap §2.5): offline capture with pages KEPT OPEN —
 * pure Dexie/outbox behaviour, no service worker involved. Two tabs of one
 * context (the normal multi-tab front desk) hold /fees and /attendance;
 * offline work queues in both, reconnect drains the queue and the
 * provisional receipt number swaps to the official one live on screen.
 *
 * A second `@sw` test reloads while offline and expects the precached
 * `/shell` document to answer; it self-skips while `public/sw.js` is absent
 * or the worker never registers (dev server).
 */

test.use({ storageState: ADMIN_STATE });

test("offline capture: payment + attendance queue, reconnect syncs and swaps numbers", async ({
  page,
  context,
}) => {
  // ---- online warm-up: both tabs open and settled --------------------------
  // Fixture pick (row 5 — fees.spec owns row 0), then park this tab on the
  // collect screen.
  const studentName = await findDefaulterName(page, 5);
  await page.goto("/fees");
  await expect(
    page.getByRole("combobox", { name: "Search student" }),
  ).toBeVisible({ timeout: 45_000 });
  await expectSynced(page);

  // Second tab: the attendance register on a group no other spec touches
  // (attendance.spec uses the default first group, 9th – A).
  const registerPage = await context.newPage();
  await registerPage.goto("/attendance");
  await registerPage.getByRole("combobox").first().click();
  await registerPage.getByRole("option", { name: /^10th – A/ }).click();
  const register = registerPage.getByRole("listbox", {
    name: "Attendance register",
  });
  await expect(register.getByRole("option").first()).toBeVisible({
    timeout: 45_000,
  });

  // ---- go offline -----------------------------------------------------------
  await context.setOffline(true);
  await expect(page.getByRole("status")).toContainText(/Working offline/, {
    timeout: 15_000,
  });

  // ---- attendance exception, fully offline (tab kept open) -----------------
  // A row that is currently plain-present, so the sheet is dirty even when a
  // previous run already saved exceptions for this group/date.
  const [target] = await presentRows(registerPage, 1);
  await target!.getByRole("button", { name: /^Mark .* absent$/ }).click();
  await registerPage
    .getByRole("button", { name: /Save (attendance|changes)/ })
    .click();
  await expect(registerPage.getByText(/Attendance saved/)).toBeVisible();

  // ---- offline payment: provisional number + queued pill --------------------
  await selectStudentForCollection(page, studentName);
  // A distinctive custom amount — never mistakable for fees.spec's full-due
  // payment (also keeps the server's duplicate heuristic out of the way).
  await page.getByLabel("Amount received").fill("137");
  await page.getByTestId("record-payment").click();

  const result = page.getByTestId("payment-result");
  await expect(result).toBeVisible();
  await expect(result.getByText(/Provisional slip/)).toBeVisible();
  await expect(result.getByText(/PRV-/).first()).toBeVisible();
  // Pill reports the queued work; the banner still says offline.
  await expect(syncPill(page)).toHaveAccessibleName(/Offline · \d+ queued/);
  await expect(page.getByRole("status")).toContainText(/Working offline/);

  // ---- reconnect: queue drains, provisional swaps to official ---------------
  await context.setOffline(false);
  await expect(result.getByText(/Receipt RCP-\d+/)).toBeVisible({
    timeout: 60_000,
  });
  await expectSynced(page);
  await expectSynced(registerPage);
});

test("@sw offline reload serves the precached shell", async ({ page, context }) => {
  const swBuilt = existsSync(path.join(__dirname, "..", "public", "sw.js"));
  test.skip(!swBuilt, "public/sw.js not built yet (scripts/build-sw.mjs) — run the full build first");

  await page.goto("/dashboard");
  // Wait for the service worker to install and activate; a dev server never
  // registers one, so a quiet 20 s means "skip", not "fail".
  const active = await page
    .waitForFunction(
      async () => {
        if (!("serviceWorker" in navigator)) return false;
        const registration = await navigator.serviceWorker.getRegistration();
        return registration?.active != null;
      },
      undefined,
      { timeout: 20_000 },
    )
    .then(() => true)
    .catch(() => false);
  test.skip(!active, "service worker did not register — run against the production build");

  // One extra reload lets a first-visit worker claim the page + finish precache.
  await page.reload();
  await page.waitForFunction(
    () => navigator.serviceWorker.controller !== null,
    undefined,
    { timeout: 15_000 },
  );
  // The /shell fallback document must be IN the precache before we cut the
  // network (05 §1.5 makes it a binding precache entry; serwist stores it
  // with a revision query param — hence ignoreSearch).
  await page.waitForFunction(
    async () => {
      for (const key of await caches.keys()) {
        const cache = await caches.open(key);
        const hit = await cache.match("/shell", { ignoreSearch: true });
        if (hit !== undefined) return true;
      }
      return false;
    },
    undefined,
    { timeout: 30_000 },
  );

  await context.setOffline(true);
  // Without a SW this reload would throw ERR_INTERNET_DISCONNECTED; with the
  // precache it must resolve to the /shell fallback document, whose client
  // route-map renders the offline app shell (05 §1.5).
  await page.reload();
  await expect(page.locator("body")).not.toBeEmpty();
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeAttached({ timeout: 30_000 });
});
