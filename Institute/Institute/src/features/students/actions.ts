"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  addStudentNote,
  changeEnrollment,
  deactivateStudent,
  deleteStudent,
  setPrimaryGuardian,
  setPrimaryPhone,
  type ChangedEnrollment,
  type StudentNoteView,
} from "@/server/services/students/students.service";

import type {
  AddStudentNoteInput,
  ChangeEnrollmentInput,
  DeactivateStudentInput,
  DeleteStudentInput,
  SetPrimaryGuardianInput,
  SetPrimaryPhoneInput,
} from "./schemas";

/**
 * Students-module Server Actions — ONLY the online-only intents of 03 §10.2:
 * enrollment state transitions (`changeEnrollment` = transfer/promote/
 * re-admit), deactivation, admin soft delete, notes, and the primary-contact
 * switches. Admission and profile/guardian/phone edits have NO action here —
 * they are outbox mutations (`students.admit`, `master.*`) even when online
 * (single write path, 05 §5.2).
 *
 * Each action: session → TenantContext (service re-checks the ADR-5
 * permission) → one service call (transaction + stamps + audit inside) →
 * `updateTag` for Class-A readers → ADR-9 `ActionResult`. Offline mirrors
 * converge via the next pull; calling screens trigger `syncNow()`.
 */

export async function changeEnrollmentAction(
  input: ChangeEnrollmentInput,
): Promise<ActionResult<ChangedEnrollment>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await changeEnrollment(ctx, input);
    updateTag(cacheTagFor("students", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function deactivateStudentAction(
  input: DeactivateStudentInput,
): Promise<ActionResult<{ studentId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await deactivateStudent(ctx, input);
    updateTag(cacheTagFor("students", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function deleteStudentAction(
  input: DeleteStudentInput,
): Promise<ActionResult<{ studentId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await deleteStudent(ctx, input);
    updateTag(cacheTagFor("students", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function addStudentNoteAction(
  input: AddStudentNoteInput,
): Promise<ActionResult<StudentNoteView>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const note = await addStudentNote(ctx, input);
    updateTag(cacheTagFor("students", ctx.instituteId, input.studentId));
    return ok(note);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function setPrimaryGuardianAction(
  input: SetPrimaryGuardianInput,
): Promise<ActionResult<{ guardianId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await setPrimaryGuardian(ctx, input);
    updateTag(cacheTagFor("students", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function setPrimaryPhoneAction(
  input: SetPrimaryPhoneInput,
): Promise<ActionResult<{ phoneId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await setPrimaryPhone(ctx, input);
    updateTag(cacheTagFor("students", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
