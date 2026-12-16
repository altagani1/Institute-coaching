import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { revealStudentPii } from "@/server/services/students/students.service";

/**
 * GET /api/v1/students/:studentId/pii — the explicit "reveal" behind the
 * masked CNIC/phone display (07 §3.2 Overview tab). Gated on
 * `students:update` (admin + receptionist — teachers never see raw PII) and
 * AUDITED per reveal (`students.student.pii_revealed`). Online-only by
 * nature: the mirror holds ciphertext, keys never leave the server.
 */
export const GET = createRoute({
  auth: "session",
  permission: "students:update",
  rateLimit: "default",
  handler: async ({ session, params, requestId }) => {
    const studentId = z.uuid().parse(params["studentId"]);
    const ctx = tenantContextFromSession(session, requestId);
    const pii = await revealStudentPii(ctx, studentId);
    return { data: pii };
  },
});
