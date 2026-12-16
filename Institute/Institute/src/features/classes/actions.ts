"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  closeBatch,
  deleteClass,
  deleteSection,
  placeScheduleSlot,
  removeScheduleSlot,
  setCurrentSession,
  type PlacedSlot,
} from "@/server/services/academic/classes.service";

import type {
  CloseBatchInput,
  DeleteClassInput,
  DeleteSectionInput,
  PlaceSlotInput,
  RemoveSlotInput,
  SetCurrentSessionInput,
} from "./schemas";

/**
 * Classes-module Server Actions — the ONLINE-ONLY intents of 03 §10.2 / 07
 * §1.5: structure deletes, timetable slot placement/removal, batch close and
 * the single-current session flip. Offline-capable structure edits have NO
 * action here (single write path — they are outbox `master.*` mutations, see
 * `mutations.offline.ts`).
 *
 * Each action: session → TenantContext (authz re-checked in the service) →
 * one service call → `updateTag` (read-your-own-writes for Class-A readers;
 * offline mirrors converge via the next pull, which the calling screen
 * triggers with `syncNow()`) → ADR-9 `ActionResult`.
 */

export async function placeScheduleSlotAction(
  input: PlaceSlotInput,
): Promise<ActionResult<PlacedSlot>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const placed = await placeScheduleSlot(ctx, input);
    updateTag(cacheTagFor("classes", ctx.instituteId));
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    return ok(placed);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function removeScheduleSlotAction(
  input: RemoveSlotInput,
): Promise<ActionResult<{ slotId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const removed = await removeScheduleSlot(ctx, input);
    updateTag(cacheTagFor("classes", ctx.instituteId));
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    return ok(removed);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function setCurrentSessionAction(
  input: SetCurrentSessionInput,
): Promise<ActionResult<{ sessionId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await setCurrentSession(ctx, input);
    updateTag(cacheTagFor("classes", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function closeBatchAction(
  input: CloseBatchInput,
): Promise<ActionResult<{ batchId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await closeBatch(ctx, input);
    updateTag(cacheTagFor("classes", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function deleteClassAction(
  input: DeleteClassInput,
): Promise<ActionResult<{ classId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await deleteClass(ctx, input);
    updateTag(cacheTagFor("classes", ctx.instituteId));
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function deleteSectionAction(
  input: DeleteSectionInput,
): Promise<ActionResult<{ sectionId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await deleteSection(ctx, input);
    updateTag(cacheTagFor("classes", ctx.instituteId));
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
