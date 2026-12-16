"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  assignTeacher,
  deleteSubject,
  endAssignment,
} from "@/server/services/academic/subjects.service";

import type {
  AssignTeacherInput,
  DeleteSubjectInput,
  EndAssignmentInput,
} from "./schemas";

/**
 * Subjects-module Server Actions — the ONLINE-ONLY intents of 03 §10.2:
 * subject soft-delete and the teacher-assignment lifecycle (`assignTeacher`
 * bumps `sync_scope_versions`, so teacher devices re-scope on their next
 * pull). Subject create/edit has NO action here — it is an outbox `master.*`
 * mutation (see `mutations.offline.ts`).
 */

export async function assignTeacherAction(
  input: AssignTeacherInput,
): Promise<ActionResult<{ assignmentId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await assignTeacher(ctx, input);
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    updateTag(cacheTagFor("teachers", ctx.instituteId));
    return ok({ assignmentId: result.assignmentId });
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function endAssignmentAction(
  input: EndAssignmentInput,
): Promise<ActionResult<{ assignmentId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await endAssignment(ctx, input);
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    updateTag(cacheTagFor("teachers", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function deleteSubjectAction(
  input: DeleteSubjectInput,
): Promise<ActionResult<{ subjectId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await deleteSubject(ctx, input);
    updateTag(cacheTagFor("subjects", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
