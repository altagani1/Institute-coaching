import { z } from "zod";

import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { hasPermission } from "@/lib/permissions";
import { UuidSchema } from "@/lib/sync-protocol";
import { withTenantTransaction } from "@/server/db/rls";
import { serverHlc } from "@/server/services/academic/hlc";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import { allocateRowVersion, syncUpdateStamp } from "@/server/services/sync/stamp";

/**
 * Teacher-leave approval (07 §5.2 approval seam; 03 §10.2 `SA approveLeave`;
 * ADR-5 row 6: `attendance:approve` is admin-only). ONLINE-ONLY by design —
 * approvals are structure/authority decisions, not field capture (03 §10.1
 * OB/SA split), so this is a Server Action write path, never an outbox type.
 *
 * The entry is corrected IN PLACE (never deleted, ADR-6) with the full stamp
 * discipline: `allocateRowVersion` + `syncUpdateStamp` inside the same
 * transaction, so the flipped `approval_status` ships through pull to every
 * mirror. The fresh SERVER HLC also makes the approval the LWW winner over
 * any stale offline re-mark of the same entry.
 *
 * `server-only` note: imported by `features/attendance/actions.ts` at
 * runtime; the poison pill is deliberately omitted here so the integration
 * suite (vitest node environment) can exercise the domain rule directly —
 * the same pattern as `write-audit.ts`.
 */

export const ApproveLeaveInputSchema = z.object({
  entryId: UuidSchema,
  /** The two resolutions of the `pending` approval state (02 Open Q8). */
  decision: z.enum(["approved", "rejected"]),
});
export type ApproveLeaveInput = z.infer<typeof ApproveLeaveInputSchema>;

export interface ApprovedLeave {
  entryId: string;
  approvalStatus: "approved" | "rejected";
}

export async function approveLeaveEntry(
  ctx: TenantContext,
  input: ApproveLeaveInput,
  now: () => number = Date.now,
): Promise<ApprovedLeave> {
  if (!hasPermission(ctx.role, "attendance:approve")) {
    throw forbiddenError(
      "Your role does not include the 'attendance:approve' permission.",
    );
  }
  const { entryId, decision } = ApproveLeaveInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const entry = await tx.attendanceEntry.findFirst({
      where: { id: entryId },
      select: { id: true, approvalStatus: true, status: true, teacherId: true },
    });
    if (entry === null) {
      throw notFoundError("ATT_ENTRY_NOT_FOUND", "The attendance entry does not exist.");
    }
    if (entry.teacherId === null || entry.approvalStatus === null) {
      throw new AppError(
        "ATT_NOT_A_LEAVE_REQUEST",
        "Only teacher leave requests carry an approval status.",
        409,
      );
    }
    if (entry.approvalStatus !== "pending") {
      throw new AppError(
        "ATT_LEAVE_ALREADY_RESOLVED",
        `This leave request was already ${entry.approvalStatus}.`,
        409,
      );
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.attendanceEntry.updateMany({
      where: { id: entryId },
      data: {
        approvalStatus: decision,
        ...syncUpdateStamp({
          rowVersion,
          hlc: serverHlc(new Date(now())),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "attendance.leave.approved",
      entityType: "attendance_entry",
      entityId: entryId,
      before: { approval_status: "pending" },
      after: { approval_status: decision },
    });

    return { entryId, approvalStatus: decision };
  });
}
