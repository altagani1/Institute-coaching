import { cacheTagFor, type CacheTag } from "@/lib/cache-tags";
import { RESOURCES, type Resource } from "@/lib/permissions";
import type { OutboxMutation, PushResult } from "@/lib/sync-protocol";
import { resolveMasterTableConfig } from "@/server/services/sync/handlers/master-tables/registry";

/**
 * Cache-tag invalidation for sync-replayed mutations (07 §0 write-path rule,
 * 06 §2.2): "sync rebase handlers invalidate the same tags … with
 * `revalidateTag(tag, 'max')` scheduled via `after()` in the push Route
 * Handler". Until Stage F nothing on the push path invalidated anything —
 * an offline payment replayed three days later would leave `'use cache'`
 * dashboard/report entries stale for their whole `cacheLife`. This module is
 * the pure half (unit-tested); the push route owns the `after()` scheduling.
 *
 * Mapping rules:
 * - only `applied` and `held` outcomes touched data (`skipped` re-executed
 *   nothing; `rejected` rolled back);
 * - named mutations map to the same tags their online Server-Action twins
 *   `updateTag` (fees SAs use `fees:{iid}:summary` / `fees:{iid}:defaulters`,
 *   expenses uses `expenses:{iid}`, attendance uses `attendance:{iid}`);
 * - `students.admit` also issues the admission invoice atomically (08 §1.5),
 *   so it invalidates the fees tags too;
 * - generic `master.create`/`master.update` resolve their `args.table`
 *   through the master-table registry to the owning module's collection tag.
 */

const FEES_QUALIFIERS = ["summary", "defaulters"] as const;

function isResource(value: string): value is Resource {
  return (RESOURCES as readonly string[]).includes(value);
}

function feesTags(instituteId: string): CacheTag[] {
  return FEES_QUALIFIERS.map((q) => cacheTagFor("fees", instituteId, q));
}

/** Untrusted-args accessor: a string field of the wire payload, or nothing. */
function argString(args: unknown, key: string): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function tagsForMutation(
  instituteId: string,
  mutation: OutboxMutation,
): CacheTag[] {
  // MutationType is branded; the mapping keys on the plain wire string.
  switch (mutation.type as string) {
    case "fees.recordPayment":
      return feesTags(instituteId);
    case "expenses.createVoucher":
      return [cacheTagFor("expenses", instituteId)];
    case "attendance.markSheet": {
      const tags: CacheTag[] = [cacheTagFor("attendance", instituteId)];
      const date = argString(mutation.args, "date");
      if (date !== undefined) {
        tags.push(cacheTagFor("attendance", instituteId, date));
      }
      return tags;
    }
    case "marks.enterMarks": {
      const tags: CacheTag[] = [cacheTagFor("marks", instituteId)];
      const sessionId = argString(mutation.args, "testSessionId");
      if (sessionId !== undefined) {
        // Session-detail progress readers (08 §0.2 `test-sessions:{iid}:{sid}`).
        tags.push(cacheTagFor("test-sessions", instituteId, sessionId));
      }
      return tags;
    }
    case "students.admit":
      return [cacheTagFor("students", instituteId), ...feesTags(instituteId)];
    case "master.create":
    case "master.update": {
      const table = argString(mutation.args, "table");
      if (table === undefined) return [];
      const config = resolveMasterTableConfig(table);
      if (config === undefined || !isResource(config.module)) return [];
      return [cacheTagFor(config.module, instituteId)];
    }
    default:
      return [];
  }
}

/**
 * Distinct tags to revalidate after a push batch. `mutations` and `results`
 * pair by `mutationId` (the push core records one result per mutation).
 */
export function syncInvalidationTags(
  instituteId: string,
  mutations: readonly OutboxMutation[],
  results: readonly PushResult[],
): CacheTag[] {
  const effective = new Set(
    results
      .filter((r) => r.status === "applied" || r.status === "held")
      .map((r) => r.mutationId),
  );
  const tags = new Set<CacheTag>();
  for (const mutation of mutations) {
    if (!effective.has(mutation.mutationId)) continue;
    for (const tag of tagsForMutation(instituteId, mutation)) tags.add(tag);
  }
  return [...tags];
}
