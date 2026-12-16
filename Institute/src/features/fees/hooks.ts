"use client";

import { useSession } from "next-auth/react";

import { type Paisa } from "@/lib/money";
import type { MirrorRow, OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";
import {
  buildLedgerStatement,
  deriveStudentDues,
  invoiceViewFromMirror,
  matchStudents,
  paymentViewFromMirror,
  type LedgerStatement,
  type PaymentView,
  type SearchableStudent,
  type StudentDues,
} from "@/features/fees/dues-core";
import {
  invoicePeriodLabel,
  paisaFromMirror,
  type ReceiptData,
} from "@/features/fees/schemas/receipt";

/**
 * Fees read hooks (06 §6.1): live Dexie queries over the mirror — collection,
 * dues, ledger and held-payment review all render offline (sync §10). Each
 * module owns its hook layer over the shared mirror (ADR-1), so the student
 * search index here is fees' own tiny join, not an import from the students
 * feature.
 */

const live = <T extends { deleted_at?: string | null }>(rows: T[]): T[] =>
  rows.filter((row) => row.deleted_at == null);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The mounted offline scope's database, or `null` (SSR / no sync session). */
export function useOfflineDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

/* -------------------------------------------------------------------------- *
 * Institute settings (timezone drives every civil-date decision)
 * -------------------------------------------------------------------------- */

export interface FeesSettings {
  timezone: string;
  receiptFooter: string | null;
}

const DEFAULT_SETTINGS: FeesSettings = {
  timezone: "Asia/Karachi",
  receiptFooter: null,
};

export function useFeesSettings(db: OfflineDb | null): FeesSettings {
  const settings = useLiveData(async () => {
    if (db === null) return undefined;
    const rows = (await db.institute_settings.toArray());
    const row = rows[0];
    if (row === undefined) return DEFAULT_SETTINGS;
    return {
      timezone: text(row["timezone"]) || DEFAULT_SETTINGS.timezone,
      receiptFooter:
        text(row["receipt_footer"]) === "" ? null : text(row["receipt_footer"]),
    };
  }, [db?.name]);
  return settings ?? DEFAULT_SETTINGS;
}

/* -------------------------------------------------------------------------- *
 * Student search index (POS search: name / admission # / phone / father)
 * -------------------------------------------------------------------------- */

interface StudentIndexEntry extends SearchableStudent {
  enrollmentId: string | null;
}

function useStudentIndex(db: OfflineDb | null): StudentIndexEntry[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [students, enrollments, phones, classes, sections, batches] =
      await Promise.all([
        db.students.toArray(),
        db.enrollments.toArray(),
        db.student_phones.toArray(),
        db.classes.toArray(),
        db.sections.toArray(),
        db.batches.toArray(),
      ]);
    const classNameById = new Map(
      live(classes).map((row) => [row.id, text(row["name"])]),
    );
    const sectionNameById = new Map(
      live(sections).map((row) => [row.id, text(row["name"])]),
    );
    const batchNameById = new Map(
      live(batches).map((row) => [row.id, text(row["name"])]),
    );

    const enrollmentByStudent = new Map<string, MirrorRow>();
    for (const enrollment of live(enrollments)) {
      const studentId = text(enrollment["student_id"]);
      const existing = enrollmentByStudent.get(studentId);
      if (
        existing === undefined ||
        (enrollment["status"] === "active" && existing["status"] !== "active")
      ) {
        enrollmentByStudent.set(studentId, enrollment);
      }
    }
    const phoneByStudent = new Map<string, string>();
    for (const phone of live(phones)) {
      const studentId = text(phone["student_id"]);
      if (phone["is_primary"] === true || !phoneByStudent.has(studentId)) {
        phoneByStudent.set(studentId, text(phone["phone_last4"]));
      }
    }

    return live(students).map((student): StudentIndexEntry => {
      const enrollment = enrollmentByStudent.get(student.id);
      const classLabel =
        enrollment === undefined
          ? ""
          : [
              classNameById.get(text(enrollment["class_id"])),
              sectionNameById.get(text(enrollment["section_id"])),
              batchNameById.get(text(enrollment["batch_id"])),
            ]
              .filter(Boolean)
              .join(" · ");
      return {
        id: student.id,
        name: text(student["full_name"]),
        fatherName: text(student["father_name"]),
        admissionNo:
          text(student["admission_no"]) || text(student["_provisional_no"]),
        phoneLast4: phoneByStudent.get(student.id) ?? "",
        classLabel,
        status: text(student["status"]),
        enrollmentId: enrollment?.id ?? null,
      };
    });
  }, [db?.name]);
}

/** Instant local student matches for the collect search (top 8). */
export function useStudentSearch(
  db: OfflineDb | null,
  query: string,
): StudentIndexEntry[] | undefined {
  const index = useStudentIndex(db);
  if (index === undefined) return undefined;
  return matchStudents(index, query) as StudentIndexEntry[];
}

export interface StudentHeader {
  id: string;
  name: string;
  fatherName: string;
  admissionNo: string;
  classLabel: string;
  status: string;
}

/** One student's identity block (ledger header, receipt data). */
export function useStudentHeader(
  db: OfflineDb | null,
  studentId: string | undefined,
): StudentHeader | undefined {
  const index = useStudentIndex(db);
  if (index === undefined || studentId === undefined) return undefined;
  return index.find((student) => student.id === studentId);
}

/* -------------------------------------------------------------------------- *
 * Dues + ledger (the two §1.6/§1.8 derivations, live)
 * -------------------------------------------------------------------------- */

async function studentMoneyRows(
  db: OfflineDb,
  studentId: string,
): Promise<{
  invoiceRows: MirrorRow[];
  paymentRows: MirrorRow[];
  allocationRows: MirrorRow[];
}> {
  const [invoiceRows, paymentRows] = await Promise.all([
    db.fee_invoices.where("student_id").equals(studentId).toArray(),
    db.fee_payments.where("student_id").equals(studentId).toArray(),
  ]);
  const paymentIds = paymentRows.map((row) => row.id);
  const allocationRows =
    paymentIds.length === 0
      ? []
      : await db.payment_allocations
          .where("payment_id")
          .anyOf(paymentIds)
          .toArray();
  return { invoiceRows, paymentRows, allocationRows };
}

/** Civil today in the institute timezone (cheap, re-evaluated per render). */
function todayCivil(timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function useStudentDues(
  db: OfflineDb | null,
  studentId: string | undefined,
): StudentDues | undefined {
  const { timezone } = useFeesSettings(db);
  return useLiveData(async () => {
    if (db === null || studentId === undefined) return undefined;
    const rows = await studentMoneyRows(db, studentId);
    return deriveStudentDues({ ...rows, today: todayCivil(timezone) });
  }, [db?.name, studentId, timezone]);
}

export function useStudentLedger(
  db: OfflineDb | null,
  studentId: string | undefined,
): LedgerStatement | undefined {
  const { timezone } = useFeesSettings(db);
  return useLiveData(async () => {
    if (db === null || studentId === undefined) return undefined;
    const rows = await studentMoneyRows(db, studentId);
    return buildLedgerStatement({
      ...rows,
      today: todayCivil(timezone),
      timezone,
    });
  }, [db?.name, studentId, timezone]);
}

/** Fine/discount/charge lines of one invoice (dues detail, waive-fine UI). */
export function useInvoiceItems(
  db: OfflineDb | null,
  invoiceId: string | undefined,
): { id: string; lineType: string; label: string; amountPaisa: Paisa }[] | undefined {
  return useLiveData(async () => {
    if (db === null || invoiceId === undefined) return undefined;
    const rows = (await db.fee_invoice_items
      .where("invoice_id")
      .equals(invoiceId)
      .toArray());
    return rows.map((row) => ({
      id: row.id,
      lineType: text(row["line_type"]),
      label: text(row["label"]),
      amountPaisa: paisaFromMirror(row["amount_paisa"]),
    }));
  }, [db?.name, invoiceId]);
}

/* -------------------------------------------------------------------------- *
 * Dues tab index (all invoices joined to students — 08 §1.9 defaulters view)
 * -------------------------------------------------------------------------- */

export interface InvoiceListRow {
  id: string;
  invoiceNo: string;
  studentId: string;
  studentName: string;
  admissionNo: string;
  classLabel: string;
  periodLabel: string;
  period: string | null;
  dueDate: string;
  netPaisa: Paisa;
  paidPaisa: Paisa;
  remainderPaisa: Paisa;
  finePaisa: Paisa;
  status: string;
  overdue: boolean;
  /** For DataTable money sorting/searching. */
  netSort: number;
  [key: string]: unknown;
}

export interface InvoicesFilter {
  /** `YYYY-MM` month of the invoice period. */
  month?: string;
  status?: string;
  classId?: string;
  sectionId?: string;
  /** Defaulters quick filter: unpaid past due date. */
  overdueOnly?: boolean;
}

export function useInvoicesIndex(
  db: OfflineDb | null,
  filter: InvoicesFilter,
): InvoiceListRow[] | undefined {
  const { timezone } = useFeesSettings(db);
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [invoices, students, enrollments, classes, sections] =
      await Promise.all([
        db.fee_invoices.toArray(),
        db.students.toArray(),
        db.enrollments.toArray(),
        db.classes.toArray(),
        db.sections.toArray(),
      ]);
    const today = todayCivil(timezone);
    const studentById = new Map(live(students).map((row) => [row.id, row]));
    const enrollmentById = new Map(enrollments.map((row) => [row.id, row]));
    const classNameById = new Map(
      live(classes).map((row) => [row.id, text(row["name"])]),
    );
    const sectionNameById = new Map(
      live(sections).map((row) => [row.id, text(row["name"])]),
    );

    const rows: InvoiceListRow[] = [];
    for (const raw of invoices) {
      const view = invoiceViewFromMirror(raw, today);
      if (view.status === "cancelled" && filter.status !== "cancelled") continue;
      if (filter.status !== undefined && view.status !== filter.status) continue;
      if (
        filter.month !== undefined &&
        (view.period === null || !view.period.startsWith(filter.month))
      ) {
        continue;
      }
      if (filter.overdueOnly === true && !view.overdue) continue;

      const enrollment = enrollmentById.get(text(raw["enrollment_id"]));
      const classId = enrollment === undefined ? "" : text(enrollment["class_id"]);
      const sectionId =
        enrollment === undefined ? "" : text(enrollment["section_id"]);
      if (filter.classId !== undefined && classId !== filter.classId) continue;
      if (filter.sectionId !== undefined && sectionId !== filter.sectionId) continue;

      const student = studentById.get(text(raw["student_id"]));
      rows.push({
        id: view.id,
        invoiceNo: view.invoiceNo,
        studentId: text(raw["student_id"]),
        studentName: student === undefined ? "—" : text(student["full_name"]),
        admissionNo:
          student === undefined
            ? ""
            : text(student["admission_no"]) || text(student["_provisional_no"]),
        classLabel: [classNameById.get(classId), sectionNameById.get(sectionId)]
          .filter(Boolean)
          .join(" – "),
        periodLabel: invoicePeriodLabel(view.period, timezone),
        period: view.period,
        dueDate: view.dueDate,
        netPaisa: view.netPaisa,
        paidPaisa: view.paidPaisa,
        remainderPaisa: view.remainderPaisa,
        finePaisa: view.finePaisa,
        status: view.status,
        overdue: view.overdue,
        netSort: Number(view.netPaisa),
      });
    }
    return rows.sort((a, b) =>
      a.dueDate === b.dueDate
        ? a.studentName.localeCompare(b.studentName)
        : a.dueDate < b.dueDate
          ? 1
          : -1,
    );
  }, [
    db?.name,
    timezone,
    filter.month,
    filter.status,
    filter.classId,
    filter.sectionId,
    filter.overdueOnly,
  ]);
}

/* -------------------------------------------------------------------------- *
 * Held payments (admin resolution surface — sync §6 G1, 08 §1.10)
 * -------------------------------------------------------------------------- */

export interface HeldPaymentRow {
  id: string;
  payment: PaymentView;
  studentName: string;
  admissionNo: string;
  /** The confirmed payment this one probably duplicates (same student +
   * amount, different device, within the 7-day window). */
  suspectedOriginal: PaymentView | null;
  [key: string]: unknown;
}

const HELD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function useHeldPayments(
  db: OfflineDb | null,
): HeldPaymentRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const heldRows = (await db.fee_payments
      .where("status")
      .equals("held")
      .toArray());
    if (heldRows.length === 0) return [];
    const students = await db.students.toArray();
    const studentById = new Map(students.map((row) => [row.id, row]));

    const rows: HeldPaymentRow[] = [];
    for (const raw of heldRows) {
      const payment = paymentViewFromMirror(raw);
      const siblings = (await db.fee_payments
        .where("student_id")
        .equals(text(raw["student_id"]))
        .toArray());
      const heldAt = Date.parse(payment.collectedAt);
      const original = siblings
        .map(paymentViewFromMirror)
        .find(
          (candidate) =>
            candidate.id !== payment.id &&
            candidate.status === "confirmed" &&
            candidate.amountPaisa === payment.amountPaisa &&
            candidate.deviceId !== payment.deviceId &&
            Number.isFinite(heldAt) &&
            Math.abs(Date.parse(candidate.collectedAt) - heldAt) <= HELD_WINDOW_MS,
        );
      const student = studentById.get(text(raw["student_id"]));
      rows.push({
        id: payment.id,
        payment,
        studentName: student === undefined ? "—" : text(student["full_name"]),
        admissionNo:
          student === undefined
            ? ""
            : text(student["admission_no"]) || text(student["_provisional_no"]),
        suspectedOriginal: original ?? null,
      });
    }
    return rows.sort((a, b) =>
      a.payment.collectedAt < b.payment.collectedAt ? 1 : -1,
    );
  }, [db?.name]);
}

/** Live held count — the amber attention badge on /fees. */
export function useHeldCount(db: OfflineDb | null): number | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    return db.fee_payments.where("status").equals("held").count();
  }, [db?.name]);
}

/* -------------------------------------------------------------------------- *
 * Fee structures + discounts (R category — listed offline, edited online)
 * -------------------------------------------------------------------------- */

export interface StructureListRow {
  id: string;
  name: string;
  classId: string | null;
  batchId: string | null;
  scopeLabel: string;
  effectiveFrom: string;
  superseded: boolean;
  items: { id: string; itemType: string; label: string; amountPaisa: Paisa; recurrence: string }[];
  monthlyTotalPaisa: Paisa;
  [key: string]: unknown;
}

export function useFeeStructures(
  db: OfflineDb | null,
): StructureListRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [structures, items, classes, batches] = await Promise.all([
      db.fee_structures.toArray(),
      db.fee_structure_items.toArray(),
      db.classes.toArray(),
      db.batches.toArray(),
    ]);
    const classNameById = new Map(
      live(classes).map((row) => [row.id, text(row["name"])]),
    );
    const batchNameById = new Map(
      live(batches).map((row) => [row.id, text(row["name"])]),
    );
    const itemsByStructure = new Map<string, MirrorRow[]>();
    for (const item of live(items)) {
      const structureId = text(item["fee_structure_id"]);
      const bucket = itemsByStructure.get(structureId);
      if (bucket === undefined) itemsByStructure.set(structureId, [item]);
      else bucket.push(item);
    }

    return live(structures)
      .map((row): StructureListRow => {
        const classId = text(row["class_id"]) === "" ? null : text(row["class_id"]);
        const batchId = text(row["batch_id"]) === "" ? null : text(row["batch_id"]);
        const structureItems = (itemsByStructure.get(row.id) ?? []).map((item) => ({
          id: item.id,
          itemType: text(item["item_type"]),
          label: text(item["label"]),
          amountPaisa: paisaFromMirror(item["amount_paisa"]),
          recurrence: text(item["recurrence"]),
        }));
        let monthlyTotalPaisa = 0n;
        for (const item of structureItems) {
          if (item.recurrence === "monthly") monthlyTotalPaisa += item.amountPaisa;
        }
        return {
          id: row.id,
          name: text(row["name"]),
          classId,
          batchId,
          scopeLabel:
            classId === null
              ? "Institute-wide default"
              : [classNameById.get(classId), batchNameById.get(batchId ?? "")]
                  .filter(Boolean)
                  .join(" · "),
          effectiveFrom: text(row["effective_from"]).slice(0, 10),
          superseded: text(row["superseded_by"]) !== "",
          items: structureItems,
          monthlyTotalPaisa,
        };
      })
      .sort((a, b) =>
        a.scopeLabel === b.scopeLabel
          ? a.effectiveFrom < b.effectiveFrom
            ? 1
            : -1
          : a.scopeLabel.localeCompare(b.scopeLabel),
      );
  }, [db?.name]);
}

export interface DiscountListRow {
  id: string;
  kind: string;
  percentBp: number | null;
  amountPaisa: Paisa | null;
  appliesTo: string | null;
  reason: string;
  reasonNote: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
}

export function useStudentDiscounts(
  db: OfflineDb | null,
  studentId: string | undefined,
): DiscountListRow[] | undefined {
  return useLiveData(async () => {
    if (db === null || studentId === undefined) return undefined;
    const rows = (await db.student_discounts
      .where("student_id")
      .equals(studentId)
      .toArray());
    return live(rows)
      .map((row) => ({
        id: row.id,
        kind: text(row["kind"]),
        percentBp:
          typeof row["percent_bp"] === "number" ? row["percent_bp"] : null,
        amountPaisa:
          row["amount_paisa"] == null ? null : paisaFromMirror(row["amount_paisa"]),
        appliesTo: text(row["applies_to"]) === "" ? null : text(row["applies_to"]),
        reason: text(row["reason"]),
        reasonNote: text(row["reason_note"]) === "" ? null : text(row["reason_note"]),
        effectiveFrom: text(row["effective_from"]).slice(0, 10),
        effectiveTo:
          text(row["effective_to"]) === ""
            ? null
            : text(row["effective_to"]).slice(0, 10),
      }))
      .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1));
  }, [db?.name, studentId]);
}

/* -------------------------------------------------------------------------- *
 * Receipt data (08 §1.7) — the client-side ReceiptData assembly
 * -------------------------------------------------------------------------- */

export interface AllocationPreviewLine {
  invoiceId: string;
  amountPaisa: Paisa;
}

/**
 * Build {@link ReceiptData} for one payment from the mirror. Authoritative
 * `payment_allocations` rows win once pulled; until then the capture-time
 * preview (same pure engine) fills the lines. Balance carries the honest
 * offline caveat when the payment has not been acked yet (08 §1.7).
 */
export function useReceiptData(
  db: OfflineDb | null,
  paymentId: string | undefined,
  previewAllocations?: AllocationPreviewLine[],
): { data: ReceiptData; synced: boolean } | undefined {
  const { data: session } = useSession();
  const { timezone, receiptFooter } = useFeesSettings(db);
  const instituteName = session?.user.instituteName ?? "";
  const cashierName = session?.user.name ?? "";
  const header = useStudentHeaderForPayment(db, paymentId);

  return useLiveData(async () => {
    if (db === null || paymentId === undefined) return undefined;
    const paymentRow = (await db.fee_payments.get(paymentId));
    if (paymentRow === undefined) return undefined;
    const payment = paymentViewFromMirror(paymentRow);

    const allocationRows = (await db.payment_allocations
      .where("payment_id")
      .equals(paymentId)
      .toArray());
    const lines =
      allocationRows.length > 0
        ? allocationRows.map((row) => ({
            invoiceId: text(row["invoice_id"]),
            amountPaisa: paisaFromMirror(row["amount_paisa"]),
          }))
        : (previewAllocations ?? []);

    const allocations = await Promise.all(
      lines.map(async (line) => {
        const invoice = (await db.fee_invoices.get(line.invoiceId));
        return {
          invoiceNo: invoice === undefined ? "—" : text(invoice["invoice_no"]),
          periodLabel: invoicePeriodLabel(
            invoice === undefined ? null : text(invoice["period"]).slice(0, 10) || null,
            timezone,
          ),
          amountPaisa: line.amountPaisa,
        };
      }),
    );
    let allocated = 0n;
    for (const line of lines) allocated += line.amountPaisa;
    const creditRemainderPaisa =
      payment.amountPaisa > allocated ? payment.amountPaisa - allocated : 0n;

    // Outstanding after this payment, as of this device's knowledge.
    const invoiceRows = await db.fee_invoices
      .where("student_id")
      .equals(text(paymentRow["student_id"]))
      .toArray();
    let balanceAfterPaisa = 0n;
    for (const row of invoiceRows) {
      const view = invoiceViewFromMirror(row, "9999-12-31");
      if (view.status === "issued" || view.status === "partially_paid") {
        balanceAfterPaisa += view.remainderPaisa;
      }
    }

    const voidRow =
      payment.status === "voided"
        ? ((await db.payment_voids
            .where("payment_id")
            .equals(paymentId)
            .first()))
        : undefined;

    const synced = payment.receiptNo !== null && !payment.pending;
    const data: ReceiptData = {
      instituteName: instituteName === "" ? "Institute" : instituteName,
      ...(receiptFooter === null ? {} : { receiptFooter }),
      timezone,
      ...(payment.receiptNo === null ? {} : { receiptNo: payment.receiptNo }),
      ...(payment.provisionalNo === null
        ? {}
        : { provisionalNo: payment.provisionalNo }),
      status:
        payment.status === "held"
          ? "held"
          : payment.status === "voided"
            ? "voided"
            : "confirmed",
      ...(voidRow === undefined ? {} : { voidReason: text(voidRow["reason"]) }),
      collectedAt: payment.collectedAt,
      method: payment.method,
      amountPaisa: payment.amountPaisa,
      studentName: header?.name ?? "—",
      ...(header === undefined || header.admissionNo === ""
        ? {}
        : { admissionNo: header.admissionNo }),
      ...(header === undefined || header.classLabel === ""
        ? {}
        : { classLabel: header.classLabel }),
      allocations,
      creditRemainderPaisa,
      balanceAfterPaisa,
      balanceAsOfLastSync: !synced,
      ...(cashierName === "" ? {} : { cashierName }),
    };
    return { data, synced };
  }, [
    db?.name,
    paymentId,
    timezone,
    receiptFooter,
    instituteName,
    cashierName,
    header?.name,
    header?.admissionNo,
    header?.classLabel,
    previewAllocations,
  ]);
}

/** Resolve the payment's student header without a second component hop. */
function useStudentHeaderForPayment(
  db: OfflineDb | null,
  paymentId: string | undefined,
): StudentHeader | undefined {
  const studentId = useLiveData(async () => {
    if (db === null || paymentId === undefined) return undefined;
    const row = (await db.fee_payments.get(paymentId));
    return row === undefined ? undefined : text(row["student_id"]);
  }, [db?.name, paymentId]);
  return useStudentHeader(db, studentId === "" ? undefined : studentId);
}
