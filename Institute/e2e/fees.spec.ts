import { expect, test } from "@playwright/test";

import {
  ADMIN_STATE,
  expectSynced,
  findDefaulterName,
  selectStudentForCollection,
} from "./support";

/**
 * Fee collection (08 §1.6): full-due payment for a seeded defaulter —
 * search → select → record (amount pre-filled at total due) → official
 * receipt number → ledger line → receipt PDF (200, application/pdf).
 */

test.use({ storageState: ADMIN_STATE });

test("collect full due: receipt number, ledger line, PDF download", async ({
  page,
}) => {
  // Pick a CURRENT defaulter from the dues tab (seeded July invoices) —
  // works run after run without reseeding. nth(0) is reserved for this spec
  // (offline.spec picks deeper rows).
  const studentName = await findDefaulterName(page, 0);

  await page.goto("/fees");
  await selectStudentForCollection(page, studentName);
  // The ledger deep-link param carries the selected student id.
  await page.waitForURL(/student=/);
  const studentId = new URL(page.url()).searchParams.get("student");
  expect(studentId).not.toBeNull();

  // Amount is preselected at total due — record as-is (full-due flow).
  const record = page.getByTestId("record-payment");
  await expect(record).toBeEnabled();
  await record.click();

  // Success panel → official receipt number once the push ack lands.
  const result = page.getByTestId("payment-result");
  await expect(result).toBeVisible();
  await expect(result).toContainText(`received from ${studentName}`);
  await expect(result.getByText(/Receipt RCP-\d+/)).toBeVisible({
    timeout: 45_000,
  });
  const receiptNo = (await result
    .getByText(/RCP-\d+/)
    .first()
    .innerText()).trim();

  // Receipt PDF: 200 + application/pdf through the authenticated session.
  const pdfHref = await result
    .getByRole("link", { name: "Download PDF" })
    .getAttribute("href");
  expect(pdfHref).not.toBeNull();
  const response = await page.request.get(pdfHref as string);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/pdf");

  // Ledger shows the payment under its receipt number.
  await expectSynced(page);
  await page.goto(`/fees/students/${studentId as string}`);
  await expect(
    page.locator("table tbody tr").filter({ hasText: receiptNo }),
  ).toHaveCount(1, { timeout: 30_000 });
});
