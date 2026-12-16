import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { listStudentDocuments } from "@/server/services/students/students.service";

/**
 * GET /api/v1/students/:studentId/documents — placeholder Documents-tab read
 * (07 §3.2): the table is wired now; storage upload lands with the files
 * stage (03 §8).
 */
export const GET = createRoute({
  auth: "session",
  permission: "students:read",
  rateLimit: "polling",
  handler: async ({ session, params, requestId }) => {
    const studentId = z.uuid().parse(params["studentId"]);
    const ctx = tenantContextFromSession(session, requestId);
    const documents = await listStudentDocuments(ctx, studentId);
    return { data: documents };
  },
});
