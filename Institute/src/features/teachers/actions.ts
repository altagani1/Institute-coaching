"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  createTeacher,
  deleteQualification,
  reviseSalary,
  setEmploymentStatus,
  type CreatedTeacher,
  type EmploymentStatusResult,
  type RevisedSalary,
} from "@/server/services/teachers/teachers.service";

import type {
  CreateTeacherInput,
  DeleteQualificationInput,
  EmploymentStatusChangeInput,
  SalaryRevisionInput,
} from "./schemas";

/**
 * Teachers-module Server Actions — the ONLINE-ONLY intents of 03 §10.2 / 07
 * §4.5: onboarding (employee_no allocation), salary revision (history +
 * current salary in one transaction), employment-status transitions (the
 * minimal offboard) and qualification deletes. Offline-capable intents
 * (profile field edits, qualification add/edit, performance notes) have NO
 * action here — single write path, they are outbox `master.*` mutations
 * (`mutations.offline.ts`).
 *
 * Every write also lands in synced tables, so the calling screen triggers
 * `syncNow()` on success — the Dexie mirror converges on the next pull and
 * the `updateTag` below covers Class-A readers (directory exports, reports).
 */

export async function createTeacherAction(
  input: CreateTeacherInput,
): Promise<ActionResult<CreatedTeacher>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const created = await createTeacher(ctx, input);
    updateTag(cacheTagFor("teachers", ctx.instituteId));
    return ok(created);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function reviseSalaryAction(
  teacherId: string,
  input: SalaryRevisionInput,
): Promise<ActionResult<RevisedSalary>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const revised = await reviseSalary(ctx, teacherId, input);
    updateTag(cacheTagFor("teachers", ctx.instituteId));
    updateTag(cacheTagFor("teachers", ctx.instituteId, teacherId));
    return ok(revised);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function setEmploymentStatusAction(
  input: EmploymentStatusChangeInput,
): Promise<ActionResult<EmploymentStatusResult>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await setEmploymentStatus(ctx, input);
    updateTag(cacheTagFor("teachers", ctx.instituteId));
    updateTag(cacheTagFor("teachers", ctx.instituteId, input.teacherId));
    // Ending assignments narrows teacher-scoped pull buckets and timetables.
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    updateTag(cacheTagFor("classes", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function deleteQualificationAction(
  input: DeleteQualificationInput,
): Promise<ActionResult<{ qualificationId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await deleteQualification(ctx, input);
    updateTag(cacheTagFor("teachers", ctx.instituteId, input.teacherId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
