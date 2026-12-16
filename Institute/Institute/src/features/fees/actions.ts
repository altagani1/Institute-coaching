"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  resolveHeldPayment,
  voidPayment,
  type ResolvedHeldPayment,
  type VoidedPayment,
} from "@/server/services/fees/payments";
import {
  cancelInvoice,
  createAdHocInvoice,
  type AdHocInvoiceView,
  type CancelledInvoiceView,
} from "@/server/services/fees/billing-invoices";
import {
  waiveFine,
  type WaivedFineView,
} from "@/server/services/fees/billing-late-fees";
import {
  reopenPeriod,
  type ReopenedPeriodView,
} from "@/server/services/fees/billing-periods";
import {
  applyDiscount,
  applyScholarship,
  createFeeStructure,
  endDiscount,
  updateFeeStructure,
  type DiscountView,
  type FeeStructureView,
} from "@/server/services/fees/billing-structures";

import {
  ResolveHeldPaymentInputSchema,
  VoidPaymentInputSchema,
  type ApplyDiscountInput,
  type ApplyScholarshipInput,
  type CancelInvoiceInput,
  type CreateAdHocInvoiceInput,
  type CreateFeeStructureInput,
  type EndDiscountInput,
  type ReopenPeriodInput,
  type ResolveHeldPaymentInput,
  type UpdateFeeStructureInput,
  type VoidPaymentInput,
  type WaiveFineInput,
} from "./schemas";

/**
 * Fees Server Actions — ONLINE-ONLY intents (03 §10.2, sync-decision §10).
 *
 * `fees.recordPayment` deliberately has NO action here: collections ride the
 * Dexie outbox even when online (single write path, 03 §1.1) and replay
 * through the `fees.recordPayment` rebase handler. This file carries the
 * `fees:approve` admin surface of the payments core:
 *
 * - {@link voidPaymentAction} — compensating void (ADR-6), 08 §1.12;
 * - {@link resolveHeldPaymentAction} — held-duplicate resolution, 08 §1.10.
 *
 * The billing half (structures, discounts, fines, period close) appends its
 * actions to this same file — one gateway per feature (ADR-1).
 */

export async function voidPaymentAction(
  input: VoidPaymentInput,
): Promise<ActionResult<VoidedPayment>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const parsed = VoidPaymentInputSchema.parse(input);
    const voided = await voidPayment(ctx, parsed);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(cacheTagFor("fees", ctx.instituteId, `ledger:${voided.studentId}`));
    updateTag(cacheTagFor("fees", ctx.instituteId, "defaulters"));
    return ok(voided);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function resolveHeldPaymentAction(
  input: ResolveHeldPaymentInput,
): Promise<ActionResult<ResolvedHeldPayment>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const parsed = ResolveHeldPaymentInputSchema.parse(input);
    const resolved = await resolveHeldPayment(ctx, parsed);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(
      cacheTagFor("fees", ctx.instituteId, `ledger:${resolved.studentId}`),
    );
    updateTag(cacheTagFor("fees", ctx.instituteId, "defaulters"));
    return ok(resolved);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

/* -------------------------------------------------------------------------- *
 * Billing half (08 §1.2–§1.5, §1.9, §2.2) — structures, discounts, manual
 * invoice ops, fine waivers, period reopening. All online-only (sync §10);
 * services re-check ADR-5 permissions (structures `fees:update`; discounts,
 * waivers and reopen `fees:approve`).
 * -------------------------------------------------------------------------- */

export async function createFeeStructureAction(
  input: CreateFeeStructureInput,
): Promise<ActionResult<FeeStructureView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const created = await createFeeStructure(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    return ok(created);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function updateFeeStructureAction(
  input: UpdateFeeStructureInput,
): Promise<ActionResult<FeeStructureView & { supersededStructureId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const updated = await updateFeeStructure(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    return ok(updated);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function applyDiscountAction(
  input: ApplyDiscountInput,
): Promise<ActionResult<DiscountView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const granted = await applyDiscount(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(cacheTagFor("fees", ctx.instituteId, `ledger:${input.studentId}`));
    return ok(granted);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function applyScholarshipAction(
  input: ApplyScholarshipInput,
): Promise<ActionResult<DiscountView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const granted = await applyScholarship(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(cacheTagFor("fees", ctx.instituteId, `ledger:${input.studentId}`));
    return ok(granted);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function endDiscountAction(
  input: EndDiscountInput,
): Promise<ActionResult<DiscountView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const ended = await endDiscount(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    return ok(ended);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function createAdHocInvoiceAction(
  input: CreateAdHocInvoiceInput,
): Promise<ActionResult<AdHocInvoiceView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const issued = await createAdHocInvoice(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(cacheTagFor("fees", ctx.instituteId, `ledger:${input.studentId}`));
    updateTag(cacheTagFor("fees", ctx.instituteId, "defaulters"));
    return ok(issued);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function cancelInvoiceAction(
  input: CancelInvoiceInput,
): Promise<ActionResult<CancelledInvoiceView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const cancelled = await cancelInvoice(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(cacheTagFor("fees", ctx.instituteId, "defaulters"));
    return ok(cancelled);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function waiveFineAction(
  input: WaiveFineInput,
): Promise<ActionResult<WaivedFineView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const waived = await waiveFine(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(cacheTagFor("fees", ctx.instituteId, "defaulters"));
    return ok(waived);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function reopenPeriodAction(
  input: ReopenPeriodInput,
): Promise<ActionResult<ReopenedPeriodView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const reopened = await reopenPeriod(ctx, input);
    updateTag(cacheTagFor("fees", ctx.instituteId, "summary"));
    updateTag(cacheTagFor("reports", ctx.instituteId, "pl"));
    return ok(reopened);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
