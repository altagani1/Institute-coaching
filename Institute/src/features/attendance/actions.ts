"use server";

import { headers } from "next/headers";
import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  approveLeaveEntry,
  type ApproveLeaveInput,
  type ApprovedLeave,
} from "@/server/services/attendance/approve-leave";

/**
 * Attendance Server Actions — the ONLINE-ONLY side of the 03 §10.1 OB/SA
 * split. Marking/correcting is NEVER here (it is the `attendance.markSheet`
 * outbox mutation, single write path); approvals are authority decisions and
 * stay online (`attendance:approve`, admin — ADR-5 row 6).
 */

async function requestId(): Promise<string> {
  return (await headers()).get("x-request-id") ?? newId();
}

/** Approve or reject a teacher leave request (07 §5.2 approval seam). */
export async function approveLeave(
  input: ApproveLeaveInput,
): Promise<ActionResult<ApprovedLeave>> {
  const rid = await requestId();
  try {
    const ctx = await buildTenantContext();
    const result = await approveLeaveEntry(ctx, input);
    updateTag(cacheTagFor("attendance", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}
