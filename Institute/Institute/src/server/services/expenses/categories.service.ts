import "server-only";

import type { Prisma } from "@prisma/client";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  categoryFormSchema,
  deleteCategorySchema,
  renameCategorySchema,
  type CategoryFormValues,
  type DeleteCategoryInput,
  type RenameCategoryInput,
} from "@/features/expenses/schemas";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit/write-audit";
import { requireExpensePermission } from "@/server/services/expenses/vouchers.service";
import { allocateRowVersion, syncCreateStamp, syncUpdateStamp } from "@/server/services/sync/stamp";

/**
 * Expense-category CRUD (02 §7.1 — category R: pull-only reference rows,
 * edited ONLINE via these Server-Action services; offline devices read the
 * mirror). System categories (seeded per 02 §17.2): rename allowed, delete
 * blocked in this layer. `uq_expense_categories_institute_id_name` (live
 * rows) backs the duplicate check.
 */

async function assertNameFree(
  tx: TenantTransaction,
  name: string,
  excludeId?: string,
): Promise<void> {
  const clash = await tx.expenseCategory.findFirst({
    where: {
      name,
      ...(excludeId === undefined ? {} : { id: { not: excludeId } }),
    },
    select: { id: true },
  });
  if (clash !== null) {
    throw new AppError(
      "EXP_DUPLICATE_CATEGORY",
      `A category named '${name}' already exists.`,
      409,
    );
  }
}

export interface CategoryResult {
  categoryId: string;
  name: string;
}

export async function createExpenseCategory(
  ctx: TenantContext,
  input: CategoryFormValues,
): Promise<CategoryResult> {
  requireExpensePermission(ctx, "expenses:update");
  const { name } = categoryFormSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    await assertNameFree(tx, name);
    const categoryId = newId();
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.expenseCategory.create({
      data: {
        id: categoryId,
        instituteId: ctx.instituteId,
        name,
        isSystem: false,
        ...syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      } as Prisma.ExpenseCategoryUncheckedCreateInput,
    });
    await writeAudit(tx, ctx, {
      action: "expenses.category.created",
      entityType: "expense_category",
      entityId: categoryId,
      after: { name },
    });
    return { categoryId, name };
  });
}

export async function renameExpenseCategory(
  ctx: TenantContext,
  input: RenameCategoryInput,
): Promise<CategoryResult> {
  requireExpensePermission(ctx, "expenses:update");
  const { categoryId, name } = renameCategorySchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const category = await tx.expenseCategory.findFirst({
      where: { id: categoryId },
      select: { name: true },
    });
    if (category === null) {
      throw notFoundError("EXP_CATEGORY_NOT_FOUND", "Category not found.");
    }
    await assertNameFree(tx, name, categoryId);
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.expenseCategory.updateMany({
      where: { id: categoryId },
      data: {
        name,
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "expenses.category.renamed",
      entityType: "expense_category",
      entityId: categoryId,
      before: { name: category.name },
      after: { name },
    });
    return { categoryId, name };
  });
}

export async function deleteExpenseCategory(
  ctx: TenantContext,
  input: DeleteCategoryInput,
): Promise<{ categoryId: string }> {
  requireExpensePermission(ctx, "expenses:delete");
  const { categoryId } = deleteCategorySchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const category = await tx.expenseCategory.findFirst({
      where: { id: categoryId },
      select: { name: true, isSystem: true },
    });
    if (category === null) {
      throw notFoundError("EXP_CATEGORY_NOT_FOUND", "Category not found.");
    }
    if (category.isSystem) {
      throw new AppError(
        "EXP_CATEGORY_SYSTEM",
        "System categories cannot be deleted (02 §17.2) — rename it instead.",
        409,
      );
    }
    const voucherCount = await tx.expenseVoucher.count({
      where: { categoryId },
    });
    const templateCount = await tx.recurringExpenseTemplate.count({
      where: { categoryId },
    });
    if (voucherCount > 0 || templateCount > 0) {
      throw new AppError(
        "EXP_CATEGORY_IN_USE",
        "This category is referenced by vouchers or recurring templates.",
        409,
        { details: { vouchers: voucherCount, templates: templateCount } },
      );
    }
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.expenseCategory.updateMany({
      where: { id: categoryId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "expenses.category.deleted",
      entityType: "expense_category",
      entityId: categoryId,
      before: { name: category.name },
    });
    return { categoryId };
  });
}
