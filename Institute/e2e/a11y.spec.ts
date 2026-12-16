import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { ADMIN_STATE } from "./support";

/**
 * Axe checks on the smoke-flow pages (06 §11, 12-roadmap §2.5): fail on any
 * SERIOUS or CRITICAL violation. No rule allowlist is currently needed —
 * add entries here (with the reason and the upstream issue) only for
 * genuinely third-party DOM we cannot fix.
 */

const IMPACTS = new Set(["serious", "critical"]);

async function expectNoSeriousViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter((violation) =>
    IMPACTS.has(violation.impact ?? ""),
  );
  expect(
    serious.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      nodes: violation.nodes.map((node) => node.target.join(" ")).slice(0, 5),
    })),
  ).toEqual([]);
}

test("a11y: /login", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expectNoSeriousViolations(page);
});

test.describe("authenticated pages", () => {
  test.use({ storageState: ADMIN_STATE });

  test("a11y: /dashboard", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page.getByText("Monthly collection").first()).toBeVisible({
      timeout: 30_000,
    });
    await expectNoSeriousViolations(page);
  });

  test("a11y: /students", async ({ page }) => {
    await page.goto("/students");
    await expect(page.locator("table tbody tr").first()).toBeVisible({
      timeout: 45_000,
    });
    await expectNoSeriousViolations(page);
  });

  test("a11y: /fees", async ({ page }) => {
    await page.goto("/fees");
    await expect(
      page.getByRole("combobox", { name: "Search student" }),
    ).toBeVisible({ timeout: 45_000 });
    await expectNoSeriousViolations(page);
  });
});
