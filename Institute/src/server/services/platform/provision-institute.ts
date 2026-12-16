import { hash } from "@node-rs/argon2";
import type { Prisma } from "@prisma/client";

import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import type { Role } from "@/lib/permissions";
import { writeAudit } from "@/server/services/audit/write-audit";

/**
 * Per-institute bootstrap (02 §17.2) — a runtime service, not a seed.
 *
 * Executed when the super admin creates an institute AND by the demo seed
 * (prisma/seed/provision.ts delegates here) — one code path, so "seeded" and
 * "created" institutes can never drift.
 *
 * Transaction contract: `provisionInstitute` runs inside the CALLER's open
 * transaction (03 §5.1 — the outer platform service owns it):
 *   - runtime: `withPlatformTransaction(ctx, (tx) => provisionInstitute(tx, …))`
 *     so `app.role = 'super_admin'` satisfies the platform RLS policies;
 *   - seed: a plain `$transaction` on a superuser connection (RLS bypassed).
 * All eight steps + the audit row therefore commit or roll back atomically.
 *
 * `server-only` note: runtime code imports the barrel
 * (`@/server/services/platform`), which carries the guard. This module omits
 * it so the seed can execute under tsx.
 */

// ---------------------------------------------------------------------------
// Defaults fixed by 02 §17.2
// ---------------------------------------------------------------------------

/** Step 3 — per-institute business-number sequences (ADR-3). */
export const DEFAULT_SEQUENCE_KINDS: ReadonlyArray<{
  kind: string;
  prefix: string;
  padWidth: number;
}> = [
  { kind: "receipt", prefix: "RCP-", padWidth: 6 },
  { kind: "invoice", prefix: "INV-", padWidth: 6 },
  { kind: "admission", prefix: "ADM-", padWidth: 6 },
  { kind: "voucher", prefix: "VCH-", padWidth: 6 },
  { kind: "employee", prefix: "EMP-", padWidth: 6 },
  { kind: "test", prefix: "TST-", padWidth: 6 },
];

/** Step 4 — the 10 system expense categories (02 §17.2) + "Fee refunds"
 * (08 §2.1 amendment: `refundCredit` auto-drafts its voucher there). */
export const SYSTEM_EXPENSE_CATEGORIES: readonly string[] = [
  "Teacher Salary",
  "Rent",
  "Electricity",
  "Gas",
  "Internet",
  "Water",
  "Cleaning",
  "Office Supplies",
  "Maintenance",
  "Misc",
  "Fee refunds",
];

/** Step 5 — default grading bands (A+ ≥ 90% … F < 33%), basis points. */
const DEFAULT_GRADING_BANDS: ReadonlyArray<{
  grade: string;
  min: number;
  max: number;
  remarks: string;
}> = [
  { grade: "A+", min: 9000, max: 10000, remarks: "Outstanding" },
  { grade: "A", min: 8000, max: 8999, remarks: "Excellent" },
  { grade: "B", min: 7000, max: 7999, remarks: "Very Good" },
  { grade: "C", min: 6000, max: 6999, remarks: "Good" },
  { grade: "D", min: 5000, max: 5999, remarks: "Satisfactory" },
  { grade: "E", min: 3300, max: 4999, remarks: "Pass" },
  { grade: "F", min: 0, max: 3299, remarks: "Fail" },
];

/** Server-stamped HLC device id (sync-decision §3.1). */
const SERVER_DEVICE_ID = "SERVER";

/** Rs 2.50 per SMS segment — dev default until the provider contract lands. */
const DEFAULT_SMS_RATE_PAISA = 250n;

/** Inactive Rs 100 default late fee (02 §17.2: "inactive until configured"). */
const DEFAULT_LATE_FEE_PAISA = 10_000n;
const DEFAULT_LATE_FEE_GRACE_DAYS = 5;

// ---------------------------------------------------------------------------
// argon2id (04 §1.1, OWASP parameters) — same parameters as the system seed.
// ---------------------------------------------------------------------------

export async function hashPassword(password: string): Promise<string> {
  return hash(password, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** Audit attribution; defaults to the freshly created institute admin. */
export interface ProvisionActor {
  userId: string;
  role: Role;
  requestId: string;
  onBehalfOf?: string;
}

export interface ProvisionInstituteInput {
  name: string;
  slug: string;
  adminEmail: string;
  adminFullName: string;
  adminPassword: string;
  /** IANA timezone; defaults to Asia/Karachi (02 §17.2). */
  timezone?: string;
  /** Caller-supplied UUIDv7 (ADR-3); minted here when absent. */
  instituteId?: string;
  /** 02 §17.2 "invited state" — default true; the demo seed passes false. */
  adminMustChangePassword?: boolean;
  /** Clock injection for deterministic seeds; defaults to now. */
  now?: Date;
}

export interface ProvisionInstituteResult {
  instituteId: string;
  adminUserId: string;
  gradingSchemeId: string;
  /** System expense category ids by name (seed uses these for vouchers). */
  expenseCategoryIds: ReadonlyMap<string, string>;
  /**
   * Final `institute_sync_counters.last_version` — the highest `row_version`
   * consumed by provisioning. Callers appending more rows in follow-up
   * transactions (the demo seed) must continue allocating from here.
   */
  lastRowVersion: bigint;
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export async function provisionInstitute(
  tx: Prisma.TransactionClient,
  input: ProvisionInstituteInput,
  actor?: ProvisionActor,
): Promise<ProvisionInstituteResult> {
  const now = input.now ?? new Date();
  const instituteId = input.instituteId ?? newId();
  const timezone = input.timezone ?? "Asia/Karachi";
  const audit = { createdAt: now, updatedAt: now, version: 1 };

  // Monotonic per-institute sync metadata (sync-decision §3.1): row_version
  // from 1..N, finalized into institute_sync_counters at the end; HLCs are
  // server-stamped with a per-call logical counter.
  let rowVersion = 0n;
  const nextRowVersion = (): bigint => (rowVersion += 1n);
  let hlcLogical = 0;
  const nextHlc = (): string =>
    encodeHlc({ physical: now.getTime(), logical: hlcLogical++, deviceId: SERVER_DEVICE_ID });

  // CPU-heavy hash first so lock-holding time inside the tx stays minimal.
  const passwordHash = await hashPassword(input.adminPassword);

  // 1. institutes + institute_settings + institute_sms_settings
  await tx.institute.create({
    data: { id: instituteId, name: input.name, slug: input.slug, status: "active", ...audit },
  });
  await tx.instituteSettings.create({
    data: {
      id: newId(),
      instituteId,
      timezone,
      ...audit,
      rowVersion: nextRowVersion(),
      hlc: nextHlc(),
    },
  });
  await tx.instituteSmsSettings.create({
    data: { instituteId, ratePaisaPerSegment: DEFAULT_SMS_RATE_PAISA, ...audit },
  });

  // 2. institute_sync_counters (last_version finalized in step 8)
  await tx.instituteSyncCounter.create({
    data: { instituteId, lastVersion: 0n, epoch: 1 },
  });

  // 3. number_sequences
  await tx.numberSequence.createMany({
    data: DEFAULT_SEQUENCE_KINDS.map((s) => ({
      instituteId,
      kind: s.kind,
      prefix: s.prefix,
      nextValue: 1n,
      padWidth: s.padWidth,
    })),
  });

  // 4. system expense categories
  const expenseCategoryIds = new Map<string, string>();
  await tx.expenseCategory.createMany({
    data: SYSTEM_EXPENSE_CATEGORIES.map((name) => {
      const id = newId();
      expenseCategoryIds.set(name, id);
      return {
        id,
        instituteId,
        name,
        isSystem: true,
        ...audit,
        rowVersion: nextRowVersion(),
        hlc: nextHlc(),
      };
    }),
  });

  // 5. default grading scheme + bands, and an inactive default late-fee rule
  const gradingSchemeId = newId();
  await tx.gradingScheme.create({
    data: {
      id: gradingSchemeId,
      instituteId,
      name: "Default Grading",
      isDefault: true,
      ...audit,
      rowVersion: nextRowVersion(),
      hlc: nextHlc(),
    },
  });
  await tx.gradingSchemeBand.createMany({
    data: DEFAULT_GRADING_BANDS.map((b) => ({
      id: newId(),
      instituteId,
      gradingSchemeId,
      minPercentBp: b.min,
      maxPercentBp: b.max,
      grade: b.grade,
      remarks: b.remarks,
      ...audit,
      rowVersion: nextRowVersion(),
      hlc: nextHlc(),
    })),
  });
  await tx.lateFeeRule.create({
    data: {
      id: newId(),
      instituteId,
      name: "Default Late Fee",
      graceDays: DEFAULT_LATE_FEE_GRACE_DAYS,
      kind: "fixed",
      amountPaisa: DEFAULT_LATE_FEE_PAISA,
      isActive: false,
      ...audit,
      rowVersion: nextRowVersion(),
      hlc: nextHlc(),
    },
  });

  // 6. institute admin user
  const adminUserId = newId();
  await tx.user.create({
    data: {
      id: adminUserId,
      instituteId,
      role: "admin",
      email: input.adminEmail,
      passwordHash,
      mustChangePassword: input.adminMustChangePassword ?? true,
      fullName: input.adminFullName,
      status: "active",
      ...audit,
    },
  });

  // 7. audit row (ADR-6), attributed to the provisioning actor
  const auditActor = actor ?? {
    userId: adminUserId,
    role: "admin" as Role,
    requestId: "provision",
  };
  await writeAudit(
    tx,
    {
      instituteId,
      userId: auditActor.userId,
      role: auditActor.role,
      requestId: auditActor.requestId,
      onBehalfOf: auditActor.onBehalfOf,
    },
    {
      action: "platform.institute.provisioned",
      entityType: "institute",
      entityId: instituteId,
      after: { name: input.name, slug: input.slug },
      occurredAt: now,
    },
  );

  // 8. finalize the sync counter to the highest row_version consumed —
  //    future allocations continue from here (a stale counter would re-issue
  //    row_versions and corrupt pull pagination).
  await tx.instituteSyncCounter.update({
    where: { instituteId },
    data: { lastVersion: rowVersion },
  });

  return {
    instituteId,
    adminUserId,
    gradingSchemeId,
    expenseCategoryIds,
    lastRowVersion: rowVersion,
  };
}
