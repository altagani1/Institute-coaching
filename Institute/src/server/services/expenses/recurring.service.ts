import "server-only";

import type { Prisma } from "@prisma/client";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { paisaFromJSON, paisaToJSON } from "@/lib/money";
import { asCivilDate, type CivilDate } from "@/lib/dates";
import {
  civilToPeriodKey,
  deleteRecurringSchema,
  isTemplateDue,
  upsertRecurringSchema,
  type DeleteRecurringInput,
  type PeriodKey,
  type RecurrenceFrequencyValue,
  type UpsertRecurringInput,
} from "@/features/expenses/schemas";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import { requireExpensePermission } from "@/server/services/expenses/vouchers.service";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import { allocateRowVersion, syncCreateStamp } from "@/server/services/sync/stamp";
import { serverHlc } from "@/server/services/academic/hlc";

/**
 * Recurring expense templates (02 §7.3 — category O: online-only, never
 * mirrored) + the materialization core the
 * `materialize-recurring-expenses` cron job calls per gated institute
 * (08 §2.2, 09 §5.2).
 *
 * Idempotency is the `last_generated_period` watermark advanced IN THE SAME
 * TRANSACTION as the generated voucher (02 §7.3 — crash-safe, no
 * duplicates); `job_runs` adds the run-level ledger on top (09 §5.1).
 */

const civilToDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

function dbDateToCivil(value: Date): CivilDate {
  return asCivilDate(value.toISOString().slice(0, 10));
}

/* -------------------------------------------------------------------------- *
 * Template CRUD (admin, online-only)
 * -------------------------------------------------------------------------- */

export interface RecurringTemplateResult {
  templateId: string;
  label: string;
}

export async function upsertRecurringExpense(
  ctx: TenantContext,
  input: UpsertRecurringInput,
): Promise<RecurringTemplateResult> {
  requireExpensePermission(ctx, "expenses:update");
  const data = upsertRecurringSchema.parse(input);
  const amountPaisa = paisaFromJSON(data.amountPaisa);
  if (amountPaisa <= 0n || data.dayOfMonth < 1 || data.dayOfMonth > 28) {
    throw new AppError(
      "EXP_RECURRENCE_INVALID",
      "Recurring expenses need a positive amount and a day between 1 and 28.",
      400,
    );
  }

  return withTenantTransaction(ctx, async (tx) => {
    const category = await tx.expenseCategory.findFirst({
      where: { id: data.categoryId },
      select: { id: true },
    });
    if (category === null) {
      throw notFoundError("EXP_CATEGORY_NOT_FOUND", "Category not found.");
    }

    const fields = {
      categoryId: data.categoryId,
      label: data.label,
      amountPaisa,
      frequency: data.frequency,
      dayOfMonth: data.dayOfMonth,
      isActive: data.isActive,
    };

    if (data.templateId === undefined) {
      const templateId = newId();
      await tx.recurringExpenseTemplate.create({
        data: {
          id: templateId,
          instituteId: ctx.instituteId,
          ...fields,
          createdBy: ctx.userId,
          updatedBy: ctx.userId,
        },
      });
      await writeAudit(tx, ctx, {
        action: "expenses.recurring.created",
        entityType: "recurring_expense_template",
        entityId: templateId,
        after: { ...fields, amountPaisa: data.amountPaisa },
      });
      return { templateId, label: data.label };
    }

    const existing = await tx.recurringExpenseTemplate.findFirst({
      where: { id: data.templateId },
      select: { label: true, amountPaisa: true, isActive: true },
    });
    if (existing === null) {
      throw notFoundError("EXP_TEMPLATE_NOT_FOUND", "Recurring expense not found.");
    }
    // Mid-month edits affect the NEXT generation only (08 §2.3) — the
    // watermark is never rewound here.
    await tx.recurringExpenseTemplate.updateMany({
      where: { id: data.templateId },
      data: { ...fields, updatedBy: ctx.userId, version: { increment: 1 } },
    });
    await writeAudit(tx, ctx, {
      action: "expenses.recurring.updated",
      entityType: "recurring_expense_template",
      entityId: data.templateId,
      before: {
        label: existing.label,
        amountPaisa: paisaToJSON(existing.amountPaisa),
        isActive: existing.isActive,
      },
      after: { ...fields, amountPaisa: data.amountPaisa },
    });
    return { templateId: data.templateId, label: data.label };
  });
}

export async function deleteRecurringExpense(
  ctx: TenantContext,
  input: DeleteRecurringInput,
): Promise<{ templateId: string }> {
  requireExpensePermission(ctx, "expenses:delete");
  const { templateId } = deleteRecurringSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const existing = await tx.recurringExpenseTemplate.findFirst({
      where: { id: templateId },
      select: { label: true },
    });
    if (existing === null) {
      throw notFoundError("EXP_TEMPLATE_NOT_FOUND", "Recurring expense not found.");
    }
    await tx.recurringExpenseTemplate.updateMany({
      where: { id: templateId },
      data: {
        deletedAt: new Date(),
        updatedBy: ctx.userId,
        version: { increment: 1 },
      },
    });
    await writeAudit(tx, ctx, {
      action: "expenses.recurring.deleted",
      entityType: "recurring_expense_template",
      entityId: templateId,
      before: { label: existing.label },
    });
    return { templateId };
  });
}

/* -------------------------------------------------------------------------- *
 * Reads (online-only list for the Recurring tab)
 * -------------------------------------------------------------------------- */

export interface RecurringTemplateRow {
  id: string;
  label: string;
  categoryId: string;
  categoryName: string;
  amountPaisa: string;
  frequency: RecurrenceFrequencyValue;
  dayOfMonth: number;
  isActive: boolean;
  lastGeneratedPeriod: PeriodKey | null;
}

export async function listRecurringExpenses(
  ctx: TenantContext,
): Promise<RecurringTemplateRow[]> {
  requireExpensePermission(ctx, "expenses:read");
  return withTenantTransaction(ctx, async (tx) => {
    const rows = await tx.recurringExpenseTemplate.findMany({
      orderBy: { label: "asc" },
      select: {
        id: true,
        label: true,
        categoryId: true,
        amountPaisa: true,
        frequency: true,
        dayOfMonth: true,
        isActive: true,
        lastGeneratedPeriod: true,
        category: { select: { name: true } },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      categoryId: row.categoryId,
      categoryName: row.category.name,
      amountPaisa: paisaToJSON(row.amountPaisa),
      frequency: row.frequency,
      dayOfMonth: row.dayOfMonth,
      isActive: row.isActive,
      lastGeneratedPeriod:
        row.lastGeneratedPeriod === null
          ? null
          : civilToPeriodKey(dbDateToCivil(row.lastGeneratedPeriod)),
    }));
  });
}

/* -------------------------------------------------------------------------- *
 * Materialization core (called by the cron job per gated institute)
 * -------------------------------------------------------------------------- */

export interface MaterializedPeriod {
  /** Vouchers created this run (0 when everything was already generated). */
  vouchersCreated: number;
  templatesConsidered: number;
}

/**
 * Generate this period's vouchers for every due active template of ONE
 * institute (`localToday` is the institute-local civil date, ADR-8). Each
 * voucher lands pre-filled with `status='recorded'` — the admin approval
 * review (08 §2.2) is where the real figure is confirmed. The watermark
 * advances with the voucher in one transaction; re-runs are no-ops.
 */
export async function materializeRecurringExpensesFor(
  ctx: TenantContext,
  localToday: CivilDate,
): Promise<MaterializedPeriod> {
  const period = civilToPeriodKey(localToday);
  const periodDate = civilToDbDate(`${period}-01`);
  const localDay = Number(localToday.slice(8, 10));

  return withTenantTransaction(ctx, async (tx) => {
    const templates = await tx.recurringExpenseTemplate.findMany({
      where: { isActive: true },
      select: {
        id: true,
        label: true,
        categoryId: true,
        amountPaisa: true,
        frequency: true,
        dayOfMonth: true,
        lastGeneratedPeriod: true,
      },
    });

    let created = 0;
    for (const template of templates) {
      const due = isTemplateDue(
        {
          lastGeneratedPeriod:
            template.lastGeneratedPeriod === null
              ? null
              : civilToPeriodKey(dbDateToCivil(template.lastGeneratedPeriod)),
          frequency: template.frequency,
          dayOfMonth: template.dayOfMonth,
        },
        period,
        localDay,
      );
      if (!due) continue;

      const voucherId = newId();
      const voucherNo = await allocateBusinessNumber(
        tx,
        ctx.instituteId,
        "voucher",
      );
      const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
      const expenseDate = civilToDbDate(
        `${period}-${String(template.dayOfMonth).padStart(2, "0")}`,
      );

      await tx.expenseVoucher.create({
        data: {
          id: voucherId,
          categoryId: template.categoryId,
          voucherNo,
          amountPaisa: template.amountPaisa,
          expenseDate,
          method: "cash",
          description: `${template.label} — recurring (${period})`,
          recurringTemplateId: template.id,
          status: "recorded",
          ...syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
        } as Prisma.ExpenseVoucherUncheckedCreateInput,
      });
      // Watermark in the SAME transaction (02 §7.3) — the crash-safe
      // no-duplicates guarantee.
      await tx.recurringExpenseTemplate.updateMany({
        where: { id: template.id },
        data: {
          lastGeneratedPeriod: periodDate,
          updatedBy: ctx.userId,
          version: { increment: 1 },
        },
      });
      await writeAudit(tx, ctx, {
        action: "expenses.recurring_voucher.generated",
        entityType: "expense_voucher",
        entityId: voucherId,
        after: {
          voucher_no: voucherNo,
          template_id: template.id,
          label: template.label,
          amount_paisa: paisaToJSON(template.amountPaisa),
          period,
        },
      });
      created += 1;
    }

    return { vouchersCreated: created, templatesConsidered: templates.length };
  });
}
