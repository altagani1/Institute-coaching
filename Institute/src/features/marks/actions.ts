"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  publishResults,
  type PublishResultsOutcome,
} from "@/server/services/marks/publish";
import { listStudentReportCards } from "@/server/services/marks/report-card";

import type {
  ListStudentReportCardsInput,
  PublishResultsInput,
  StudentReportCardSummary,
} from "./schemas";

/**
 * Marks Server Actions — the ONLINE-ONLY intents (03 §10.2). Marks ENTRY has
 * no action here: it is the offline `marks.enterMarks` outbox mutation
 * (`mutations.offline.ts`, single write path per 05 §5.2).
 */

/** `publishResults` (admin, `marks:approve`): grades + ranks + report cards. */
export async function publishResultsAction(
  input: PublishResultsInput,
): Promise<ActionResult<PublishResultsOutcome>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await publishResults(ctx, input);
    updateTag(
      cacheTagFor("marks", ctx.instituteId, `results:${result.testSessionId}`),
    );
    updateTag(cacheTagFor("test-sessions", ctx.instituteId));
    updateTag(
      cacheTagFor("test-sessions", ctx.instituteId, result.testSessionId),
    );
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

/**
 * Result-history read for the student profile Results tab (08 §6.5).
 * `report_cards` is Category O — never mirrored — and the profile shell is a
 * static Class-B page, so this online-only read rides a Server Action rather
 * than a new public endpoint (03 §10.2 keeps the marks surface minimal).
 */
export async function listStudentReportCardsAction(
  input: ListStudentReportCardsInput,
): Promise<ActionResult<StudentReportCardSummary[]>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    return ok(await listStudentReportCards(ctx, input));
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
