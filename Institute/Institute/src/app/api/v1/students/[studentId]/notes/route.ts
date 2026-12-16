import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { listStudentNotes } from "@/server/services/students/students.service";

/**
 * GET /api/v1/students/:studentId/notes — the online read behind the profile
 * Notes tab (category O, 07 §3.3; React Query per 06 §6.2). Teacher reads
 * are DAL-scoped to assigned groups inside the service.
 */
export const GET = createRoute({
  auth: "session",
  permission: "students:read",
  rateLimit: "polling",
  handler: async ({ session, params, requestId }) => {
    const studentId = z.uuid().parse(params["studentId"]);
    const ctx = tenantContextFromSession(session, requestId);
    const notes = await listStudentNotes(ctx, studentId);
    return { data: notes };
  },
});
