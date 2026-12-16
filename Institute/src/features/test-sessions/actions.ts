"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  bulkCreateTests,
  createTestSession,
  deleteTest,
  updateTestSession,
  upsertTest,
  type BulkCreateResult,
  type SessionResult,
  type TestUpsertResult,
} from "@/server/services/test-sessions/service";

import type {
  BulkCreateTestsInput,
  CreateTestSessionInput,
  DeleteTestInput,
  UpdateTestSessionInput,
  UpsertTestInput,
} from "./schemas";

/**
 * Test-sessions Server Actions (03 §10.2) — sessions/tests are Category R:
 * written ONLINE here (service stamps every row so the write ships through
 * pull to teacher mirrors), read offline from the mirror. Each action:
 * session → TenantContext → one service call → `updateTag` (online readers;
 * mirrors converge via the next pull, which the calling screen triggers with
 * `syncNow()`) → ADR-9 `ActionResult`.
 */

function invalidate(instituteId: string, sessionId: string): void {
  updateTag(cacheTagFor("test-sessions", instituteId));
  updateTag(cacheTagFor("test-sessions", instituteId, sessionId));
}

export async function createTestSessionAction(
  input: CreateTestSessionInput,
): Promise<ActionResult<SessionResult>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await createTestSession(ctx, input);
    invalidate(ctx.instituteId, result.sessionId);
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function updateTestSessionAction(
  input: UpdateTestSessionInput,
): Promise<ActionResult<{ sessionId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await updateTestSession(ctx, input);
    invalidate(ctx.instituteId, result.sessionId);
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function upsertTestAction(
  input: UpsertTestInput,
): Promise<ActionResult<TestUpsertResult>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await upsertTest(ctx, input);
    invalidate(ctx.instituteId, input.testSessionId);
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function bulkCreateTestsAction(
  input: BulkCreateTestsInput,
): Promise<ActionResult<BulkCreateResult>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await bulkCreateTests(ctx, input);
    invalidate(ctx.instituteId, input.testSessionId);
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

export async function deleteTestAction(
  input: DeleteTestInput,
): Promise<ActionResult<{ testId: string }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const result = await deleteTest(ctx, input);
    updateTag(cacheTagFor("test-sessions", ctx.instituteId));
    return ok(result);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
