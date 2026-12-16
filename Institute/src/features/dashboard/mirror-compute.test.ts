import { describe, expect, it } from "vitest";

import { asCivilDate } from "@/lib/dates";
import type { MirrorRow } from "@/offline/db";
import { invoiceViewFromMirror } from "@/features/fees/dues-core";
import {
  computeAnnouncements,
  computeAttendanceToday,
  computeBirthdays,
  computeCollectionTrend,
  computeExpenseBreakdown,
  computeHeldCount,
  computeMonthlyCollection,
  computeMonthlyExpenses,
  computePendingFees,
  computeStudentCount,
  computeTeacherCount,
} from "@/features/dashboard/mirror-compute";

/**
 * Offline-fallback parity suite (07 §6.2 (b)): the mirror recompute must
 * produce the same numbers the server queries produce for the same facts.
 * Fixtures are mirror-row images (snake_case, paisa as decimal strings —
 * exactly what pull writes). The outstanding math is cross-checked against
 * the fees module's own dues-core derivation, the binding formula owner.
 */

const TZ = "Asia/Karachi";

const row = (fields: Record<string, unknown> & { id: string }): MirrorRow =>
  fields;

/* ----------------------------- students count ---------------------------- */

describe("computeStudentCount", () => {
  const batches = [
    row({ id: "b-active", status: "active" }),
    row({ id: "b-closed", status: "closed" }),
  ];
  const enrollments = [
    row({ id: "e1", student_id: "s1", class_id: "c1", section_id: "x1", batch_id: "b-active", status: "active" }),
    row({ id: "e2", student_id: "s2", class_id: "c1", section_id: "x1", batch_id: "b-active", status: "active" }),
    // transferred-out row for s2 — terminal, must not double-count
    row({ id: "e3", student_id: "s2", class_id: "c2", section_id: "x9", batch_id: "b-active", status: "transferred" }),
    // active enrollment in a CLOSED batch — batch-aware count excludes it
    row({ id: "e4", student_id: "s3", class_id: "c1", section_id: "x1", batch_id: "b-closed", status: "active" }),
    // soft-deleted row
    row({ id: "e5", student_id: "s4", class_id: "c1", section_id: "x1", batch_id: "b-active", status: "active", deleted_at: "2026-01-01T00:00:00Z" }),
  ];

  it("counts distinct active enrollments in active batches", () => {
    expect(computeStudentCount(enrollments, batches)).toEqual({ value: 2 });
  });

  it("teacher variant filters to the assigned triples", () => {
    expect(
      computeStudentCount(enrollments, batches, [
        { classId: "c1", sectionId: "x1", batchId: "b-active" },
      ]),
    ).toEqual({ value: 2 });
    expect(
      computeStudentCount(enrollments, batches, [
        { classId: "c9", sectionId: "x9", batchId: "b-active" },
      ]),
    ).toEqual({ value: 0 });
  });
});

describe("computeTeacherCount", () => {
  it("counts active employment only", () => {
    expect(
      computeTeacherCount([
        row({ id: "t1", employment_status: "active" }),
        row({ id: "t2", employment_status: "resigned" }),
        row({ id: "t3", employment_status: "active", deleted_at: "2026-01-01T00:00:00Z" }),
      ]),
    ).toEqual({ value: 1 });
  });
});

/* ------------------------------ collections ------------------------------ */

describe("computeMonthlyCollection / trend", () => {
  const payments = [
    // 2026-07-10 15:00 PKT
    row({ id: "p1", status: "confirmed", amount_paisa: "150000", collected_at: "2026-07-10T10:00:00.000Z" }),
    // Karachi month edge: 2026-06-30 19:30 UTC = 2026-07-01 00:30 PKT → July
    row({ id: "p2", status: "confirmed", amount_paisa: "50000", collected_at: "2026-06-30T19:30:00.000Z" }),
    // held and voided are NEVER income (07 §6.5)
    row({ id: "p3", status: "held", amount_paisa: "999900", collected_at: "2026-07-11T10:00:00.000Z" }),
    row({ id: "p4", status: "voided", amount_paisa: "888800", collected_at: "2026-07-12T10:00:00.000Z" }),
    // June payment
    row({ id: "p5", status: "confirmed", amount_paisa: "70000", collected_at: "2026-06-15T08:00:00.000Z" }),
  ];

  it("sums confirmed payments by civil month in the institute tz", () => {
    expect(computeMonthlyCollection(payments, "2026-07", TZ)).toBe(200000);
    expect(computeMonthlyCollection(payments, "2026-06", TZ)).toBe(70000);
  });

  it("buckets the 6-month trend and zero-fills empty months", () => {
    expect(
      computeCollectionTrend(payments, ["2026-05", "2026-06", "2026-07"], TZ),
    ).toEqual([
      { month: "2026-05", collectedPaisa: 0 },
      { month: "2026-06", collectedPaisa: 70000 },
      { month: "2026-07", collectedPaisa: 200000 },
    ]);
  });
});

/* ------------------------------ pending fees ------------------------------ */

describe("computePendingFees", () => {
  const invoices = [
    row({ id: "i1", status: "issued", net_paisa: "100000", paid_paisa: "0", period: "2026-07-01", invoice_no: "INV-1", due_date: "2026-07-10", gross_paisa: "100000", discount_paisa: "0", fine_paisa: "0", created_at: "2026-07-01T00:00:00Z" }),
    row({ id: "i2", status: "partially_paid", net_paisa: "80000", paid_paisa: "30000", period: "2026-06-01", invoice_no: "INV-2", due_date: "2026-06-10", gross_paisa: "80000", discount_paisa: "0", fine_paisa: "0", created_at: "2026-06-01T00:00:00Z" }),
    // fully paid + cancelled are not outstanding
    row({ id: "i3", status: "paid", net_paisa: "50000", paid_paisa: "50000", period: "2026-07-01", invoice_no: "INV-3", due_date: "2026-07-10", gross_paisa: "50000", discount_paisa: "0", fine_paisa: "0", created_at: "2026-07-01T00:00:00Z" }),
    row({ id: "i4", status: "cancelled", net_paisa: "60000", paid_paisa: "0", period: "2026-07-01", invoice_no: "INV-4", due_date: "2026-07-10", gross_paisa: "60000", discount_paisa: "0", fine_paisa: "0", created_at: "2026-07-01T00:00:00Z" }),
  ];

  it("computes Σ max(net − paid, 0) over open invoices with the MoM cohort split", () => {
    expect(computePendingFees(invoices, "2026-07", "2026-06")).toEqual({
      outstandingPaisa: 150000,
      openInvoices: 2,
      currentMonthOutstandingPaisa: 100000,
      previousMonthOutstandingPaisa: 50000,
    });
  });

  it("agrees with the fees module's dues-core remainder math", () => {
    const today = "2026-07-26";
    let expected = 0n;
    for (const invoice of invoices) {
      const view = invoiceViewFromMirror(invoice, today);
      if (view.status === "issued" || view.status === "partially_paid") {
        expected += view.remainderPaisa;
      }
    }
    expect(BigInt(computePendingFees(invoices, "2026-07", "2026-06").outstandingPaisa)).toBe(expected);
  });
});

/* -------------------------------- expenses -------------------------------- */

describe("computeMonthlyExpenses / breakdown", () => {
  const categories = [
    row({ id: "cat-rent", name: "Rent" }),
    row({ id: "cat-util", name: "Utilities" }),
  ];
  const vouchers = [
    row({ id: "v1", status: "approved", amount_paisa: "500000", expense_date: "2026-07-01", category_id: "cat-rent" }),
    row({ id: "v2", status: "recorded", amount_paisa: "120000", expense_date: "2026-07-15", category_id: "cat-util" }),
    row({ id: "v3", status: "voided", amount_paisa: "999999", expense_date: "2026-07-20", category_id: "cat-rent" }),
    row({ id: "v4", status: "approved", amount_paisa: "70000", expense_date: "2026-06-30", category_id: "cat-rent" }),
  ];

  it("sums recorded + approved (never voided) vouchers of the month", () => {
    expect(computeMonthlyExpenses(vouchers, "2026-07")).toBe(620000);
    expect(computeMonthlyExpenses(vouchers, "2026-06")).toBe(70000);
  });

  it("slices by category, largest first", () => {
    expect(computeExpenseBreakdown(vouchers, categories, "2026-07")).toEqual([
      { categoryId: "cat-rent", category: "Rent", amountPaisa: 500000 },
      { categoryId: "cat-util", category: "Utilities", amountPaisa: 120000 },
    ]);
  });
});

/* ------------------------------- attendance ------------------------------- */

describe("computeAttendanceToday", () => {
  const date = asCivilDate("2026-07-26");

  it("returns the empty summary with a NULL percentage when no sheet exists (no sheet ⇒ no data)", () => {
    const result = computeAttendanceToday([], [], [], date);
    expect(result).toEqual({
      sheetsMarked: 0,
      roster: 0,
      present: 0,
      absent: 0,
      late: 0,
      leave: 0,
      halfDay: 0,
      percentage: null,
    });
  });

  it("derives present from roster minus deviations and applies the binding % formula", () => {
    const sheets = [
      row({
        id: "sh1",
        sheet_type: "student",
        attendance_date: "2026-07-26",
        class_id: "c1",
        section_id: "x1",
        batch_id: "b1",
        roster_count: 40,
      }),
    ];
    const entries = [
      row({ id: "a1", sheet_id: "sh1", student_id: "s1", status: "absent" }),
      row({ id: "a2", sheet_id: "sh1", student_id: "s2", status: "absent" }),
      row({ id: "a3", sheet_id: "sh1", student_id: "s3", status: "absent" }),
      row({ id: "a4", sheet_id: "sh1", student_id: "s4", status: "late" }),
      row({ id: "a5", sheet_id: "sh1", student_id: "s5", status: "late" }),
      row({ id: "a6", sheet_id: "sh1", student_id: "s6", status: "leave" }),
      row({ id: "a7", sheet_id: "sh1", student_id: "s7", status: "half_day" }),
      // explicit present override — a correction, NOT a deviation
      row({ id: "a8", sheet_id: "sh1", student_id: "s8", status: "present" }),
    ];
    const result = computeAttendanceToday(sheets, entries, [], date);
    expect(result.sheetsMarked).toBe(1);
    expect(result.roster).toBe(40);
    expect(result.present).toBe(33);
    expect(result.absent).toBe(3);
    expect(result.late).toBe(2);
    expect(result.leave).toBe(1);
    expect(result.halfDay).toBe(1);
    // (33 + 2 + 0.5×1) / (40 − 1) — 07 §5.7, via lib/attendance.
    expect(result.percentage).toBeCloseTo((35.5 / 39) * 100, 6);
  });

  it("falls back to the date-sensitive enrollment roster and honors the teacher group filter", () => {
    const sheets = [
      row({ id: "sh1", sheet_type: "student", attendance_date: "2026-07-26", class_id: "c1", section_id: "x1", batch_id: "b1", roster_count: null }),
      row({ id: "sh2", sheet_type: "student", attendance_date: "2026-07-26", class_id: "c2", section_id: "x2", batch_id: "b1", roster_count: 10 }),
    ];
    const enrollments = [
      row({ id: "e1", student_id: "s1", class_id: "c1", section_id: "x1", batch_id: "b1", status: "active", enrolled_on: "2026-01-05" }),
      row({ id: "e2", student_id: "s2", class_id: "c1", section_id: "x1", batch_id: "b1", status: "active", enrolled_on: "2026-01-05" }),
      // enrolled AFTER the sheet date — not on this roster (07 §5.7)
      row({ id: "e3", student_id: "s3", class_id: "c1", section_id: "x1", batch_id: "b1", status: "active", enrolled_on: "2026-08-01" }),
    ];
    const entries = [
      row({ id: "a1", sheet_id: "sh1", student_id: "s1", status: "absent" }),
    ];
    const scoped = computeAttendanceToday(sheets, entries, enrollments, date, [
      { classId: "c1", sectionId: "x1", batchId: "b1" },
    ]);
    expect(scoped.sheetsMarked).toBe(1);
    expect(scoped.roster).toBe(2);
    expect(scoped.present).toBe(1);
    expect(scoped.absent).toBe(1);
  });
});

/* ------------------------------ held payments ----------------------------- */

describe("computeHeldCount", () => {
  it("counts only held payments", () => {
    expect(
      computeHeldCount([
        row({ id: "p1", status: "held" }),
        row({ id: "p2", status: "confirmed" }),
        row({ id: "p3", status: "held" }),
        row({ id: "p4", status: "voided" }),
      ]),
    ).toBe(2);
  });
});

/* -------------------------------- birthdays ------------------------------- */

describe("computeBirthdays", () => {
  it("matches the month/day window across a month boundary, active students only", () => {
    const students = [
      row({ id: "s1", full_name: "Ali", status: "active", date_of_birth: "2015-07-28" }),
      row({ id: "s2", full_name: "Bilal", status: "active", date_of_birth: "2014-08-01" }),
      row({ id: "s3", full_name: "Zara", status: "inactive", date_of_birth: "2015-07-29" }),
      row({ id: "s4", full_name: "Sara", status: "active", date_of_birth: "2016-08-05" }),
      row({ id: "s5", full_name: "NoDob", status: "active", date_of_birth: null }),
    ];
    const items = computeBirthdays(students, asCivilDate("2026-07-27"));
    expect(items.map((i) => [i.name, i.day])).toEqual([
      ["Ali", "2026-07-28"],
      ["Bilal", "2026-08-01"],
    ]);
  });

  it("surfaces Feb-29 birthdays on Feb-28 in non-leap years", () => {
    const students = [
      row({ id: "s1", full_name: "Leap", status: "active", date_of_birth: "2016-02-29" }),
    ];
    expect(
      computeBirthdays(students, asCivilDate("2027-02-22")).map((i) => i.day),
    ).toEqual(["2027-02-28"]);
    // In a leap year the same student matches the real Feb-29.
    expect(
      computeBirthdays(students, asCivilDate("2028-02-23")).map((i) => i.day),
    ).toEqual(["2028-02-29"]);
  });
});

/* ------------------------------ announcements ----------------------------- */

describe("computeAnnouncements", () => {
  const now = "2026-07-26T12:00:00.000Z";
  it("keeps the 5 latest published, unexpired announcements", () => {
    const announcements = [
      row({ id: "n1", title: "Draft", status: "draft", publish_at: "2026-07-25T00:00:00Z" }),
      row({ id: "n2", title: "Expired", status: "published", publish_at: "2026-07-01T00:00:00Z", expires_at: "2026-07-20T00:00:00Z" }),
      ...Array.from({ length: 6 }, (_, i) =>
        row({
          id: `p${i}`,
          title: `Notice ${i}`,
          status: "published",
          publish_at: `2026-07-1${i}T00:00:00Z`,
        }),
      ),
    ];
    const items = computeAnnouncements(announcements, now);
    expect(items).toHaveLength(5);
    expect(items.map((i) => i.title)).toEqual([
      "Notice 5",
      "Notice 4",
      "Notice 3",
      "Notice 2",
      "Notice 1",
    ]);
  });

  it("renders a clean empty state when the table is empty", () => {
    expect(computeAnnouncements([], now)).toEqual([]);
  });
});
