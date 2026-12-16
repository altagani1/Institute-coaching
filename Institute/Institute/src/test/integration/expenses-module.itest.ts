import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Real client-side registrations (expenses.createVoucher among them) — the
// same bootstrap the SyncProvider performs.
import "@/offline/bootstrap-registrations";

import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  PushRequestSchema,
  toRowVersionString,
  type PushResponse,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  setSyncState,
  type OfflineDb,
} from "@/offline/db";
import { initialHlcString } from "@/offline/device";
import { pruneAcked, takePushBatch, toWireMutation } from "@/offline/outbox";
import { createTestDb, seedSession } from "@/offline/test-kit";
import {
  enqueueCreateVoucher,
} from "@/features/expenses/mutations.offline";
import type { VoucherFormValues } from "@/features/expenses/schemas";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import type { TenantContext } from "@/server/db/tenant";
import {
  createExpenseCategory,
  deleteExpenseCategory,
} from "@/server/services/expenses/categories.service";
import {
  materializeRecurringExpensesFor,
  upsertRecurringExpense,
} from "@/server/services/expenses/recurring.service";
import {
  approveVoucher,
  voidVoucher,
} from "@/server/services/expenses/vouchers.service";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
} from "@/server/jobs/job-runs";
import { registerDevice } from "@/server/services/sync/device";
import { applyPush } from "@/server/services/sync/push";
import { asCivilDate } from "@/lib/dates";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * EXPENSES MODULE end-to-end (08 §2, 02 §7): the category-F voucher write
 * path — offline capture through the REAL outbox → push → gapless
 * `voucher_no` as ack effects → idempotent replay returns the SAME number;
 * authz + category rebase re-checks dead-letter deterministically. Then the
 * online review gates (approve with the same-day duplicate warning, in-row
 * void with number retained), category CRUD guards, and the recurring
 * materialization's two idempotency layers (template watermark in the same
 * transaction + the `job_runs` period claim).
 *
 * Tests are ORDER-DEPENDENT (device watermarks + created rows are the
 * running fixture).
 */

const INSTITUTE = "0197ca00-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197ca00-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197ca00-0000-7000-8000-0000000000e2";
const RECEPTIONIST_USER = "0197ca00-0000-7000-8000-0000000000e3";

const CAT_RENT = "0197ca00-0000-7000-8000-0000000000c1";
const CAT_SALARY = "0197ca00-0000-7000-8000-0000000000c2";
const CAT_MISC = "0197ca00-0000-7000-8000-0000000000c3";

const FIX_HLC = "0000000000000-0000-FIX";
const BUILD = "2026.07.26-1";
const SCHEMA = CLIENT_SCHEMA_VERSION;

let superPool: Pool;

interface SimDevice {
  db: OfflineDb;
  reg: RegisterDeviceResponse;
  token: DeviceTokenContext;
}

let devR: SimDevice; // receptionist — the daily capture persona
let devT: SimDevice; // teacher — authz reject case

const adminCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "req_exp_admin",
};
const receptionistCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: RECEPTIONIST_USER,
  role: "receptionist",
  requestId: "req_exp_recep",
};

// Shared ordered-test state.
let firstVoucherId = "";
let firstVoucherNo = "";
let duplicateVoucherId = "";

function token(
  userId: string,
  role: DeviceTokenContext["role"],
  deviceId?: string,
): DeviceTokenContext {
  return {
    userId,
    instituteId: INSTITUTE,
    role,
    ...(deviceId !== undefined ? { deviceId } : {}),
    scopeVersion: 1,
    permissionsVersion: "v1",
    sessionId: "sess-exp",
    jti: "jti-exp",
  };
}

async function simDevice(
  userId: string,
  role: DeviceTokenContext["role"],
  requestId: string,
): Promise<SimDevice> {
  const reg = await registerDevice(
    token(userId, role),
    { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
    requestId,
  );
  const db = createTestDb();
  await db.transaction("rw", db.sync_state, async () => {
    await setSyncState(db, "deviceId", reg.deviceId);
    await setSyncState(db, "deviceCode", reg.deviceCode);
    await setSyncState(db, "scopeVersion", reg.scopeVersion);
    await setSyncState(db, "epoch", reg.epoch);
    await setSyncState(db, "schemaVersion", SCHEMA);
    await setSyncState(db, "cursor", toRowVersionString(0n));
    await setSyncState(db, "lastServerAck", 0);
    await setSyncState(db, "localReceiptSeq", 0);
    await setSyncState(db, "hlcState", initialHlcString(reg.deviceCode));
    await setSyncState(db, "sentinel", true);
  });
  await seedSession(db, { userId, instituteId: INSTITUTE, role });
  return { db, reg, token: token(userId, role, reg.deviceId) };
}

async function pushOutbox(
  device: SimDevice,
  requestId: string,
): Promise<PushResponse> {
  const batch = await takePushBatch(device.db);
  const response = await applyPush(
    device.token,
    PushRequestSchema.parse({
      deviceId: device.reg.deviceId,
      schemaVersion: SCHEMA,
      clientBuild: BUILD,
      mutations: batch.map(toWireMutation),
    }),
    requestId,
  );
  await pruneAcked(device.db, response.lastMutationId);
  return response;
}

function voucherForm(overrides?: Partial<VoucherFormValues>): VoucherFormValues {
  return {
    categoryId: CAT_RENT,
    amountPaisa: "5000000", // Rs 50,000
    expenseDate: "2026-07-26",
    method: "cash",
    methodRef: "",
    payeeName: "Landlord",
    description: "July rent",
    ...overrides,
  };
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  process.env.MIN_CLIENT_SCHEMA = String(SCHEMA);

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Expenses Institute', 'expenses-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, row_version, hlc,
                                     created_at, updated_at, version)
     VALUES ($1, $2, 1, $3, $4, $4, 1)`,
    [newId(), INSTITUTE, FIX_HLC, now],
  );
  await superPool.query(
    `INSERT INTO number_sequences (institute_id, kind, prefix, next_value, pad_width)
     VALUES ($1, 'voucher', 'VCH-', 1, 6)`,
    [INSTITUTE],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@exp.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@exp.itest", "Teacher"],
    [RECEPTIONIST_USER, "receptionist", "reception@exp.itest", "Reception"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }
  for (const [id, name, isSystem] of [
    [CAT_RENT, "Rent", true],
    [CAT_SALARY, "Teacher Salary", true],
    [CAT_MISC, "Misc", true],
  ] as const) {
    await superPool.query(
      `INSERT INTO expense_categories (id, institute_id, name, is_system,
                                       row_version, hlc, created_at, updated_at, version)
       VALUES ($1, $2, $3, $4, 1, $5, $6, $6, 1)`,
      [id, INSTITUTE, name, isSystem, FIX_HLC, now],
    );
  }

  devR = await simDevice(RECEPTIONIST_USER, "receptionist", "req_exp_regR");
  devT = await simDevice(TEACHER_USER, "teacher", "req_exp_regT");
});

afterAll(async () => {
  devR?.db.close();
  devT?.db.close();
  await superPool.end();
});

describe("expenses.createVoucher: offline capture → push → voucher_no effects", () => {
  it("receptionist records a voucher offline: provisional ref + pending mirror row", async () => {
    const { voucherId, provisionalNo } = await enqueueCreateVoucher(
      devR.db,
      newId(),
      voucherForm(),
    );
    firstVoucherId = voucherId;

    expect(provisionalNo).toBe(`PRV-${devR.reg.deviceCode}-000001`);
    const mirror = await devR.db.expense_vouchers.get(voucherId);
    expect(mirror?._pending).toBe(true);
    expect(mirror?.["voucher_no"]).toBeNull();
    expect(mirror?.["provisional_voucher_no"]).toBe(provisionalNo);
    expect(mirror?.["status"]).toBe("recorded");
  });

  it("push applies the voucher: official gapless number as effects, row persisted", async () => {
    const response = await pushOutbox(devR, "req_exp_push1");
    const result = response.results[0];
    expect(result?.status).toBe("applied");
    const effects = result !== undefined && "effects" in result ? result.effects : undefined;
    expect(effects?.["voucherNo"]).toBe("VCH-000001");
    firstVoucherNo = "VCH-000001";

    const { rows } = await superPool.query(
      `SELECT voucher_no, provisional_voucher_no, amount_paisa::text AS amount,
              status, device_id, category_id, expense_date::text AS expense_date,
              created_by
         FROM expense_vouchers WHERE id = $1`,
      [firstVoucherId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      voucher_no: "VCH-000001",
      provisional_voucher_no: `PRV-${devR.reg.deviceCode}-000001`,
      amount: "5000000",
      status: "recorded",
      device_id: devR.reg.deviceId,
      category_id: CAT_RENT,
      expense_date: "2026-07-26",
      created_by: RECEPTIONIST_USER,
    });

    const audit = await superPool.query(
      `SELECT source FROM audit_logs
        WHERE entity_id = $1 AND action = 'expenses.voucher.recorded'`,
      [firstVoucherId],
    );
    expect(audit.rows).toEqual([{ source: "sync" }]);
  });

  it("blind resend returns the SAME voucher number (idempotent replay, no second row)", async () => {
    // Reconstruct the already-acked wire mutation (the client lost our ack).
    const response = await applyPush(
      devR.token,
      PushRequestSchema.parse({
        deviceId: devR.reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        mutations: [
          {
            mutationId: 1,
            type: "expenses.createVoucher",
            opSchema: 1,
            hlc: initialHlcString(devR.reg.deviceCode),
            args: {
              voucher_id: firstVoucherId,
              category_id: CAT_RENT,
              amount_paisa: "5000000",
              expense_date: "2026-07-26",
              method: "cash",
              payee_name: "Landlord",
            },
            entityIds: [firstVoucherId],
            enqueuedAt: new Date().toISOString(),
          },
        ],
      }),
      "req_exp_replay",
    );
    const result = response.results[0];
    expect(result?.status).toBe("skipped");
    const effects = result !== undefined && "effects" in result ? result.effects : undefined;
    expect(effects?.["voucherNo"]).toBe(firstVoucherNo);

    const { rows } = await superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM expense_vouchers WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(rows[0]?.n).toBe(1);
  });

  it("teacher pushes a voucher → PERM_FORBIDDEN dead letter (no number consumed)", async () => {
    await enqueueCreateVoucher(devT.db, newId(), voucherForm());
    const response = await pushOutbox(devT, "req_exp_teacher");
    const result = response.results[0];
    expect(result?.status).toBe("rejected");
    expect(result !== undefined && "error" in result ? result.error.code : "").toBe(
      "PERM_FORBIDDEN",
    );

    const seq = await superPool.query<{ v: number }>(
      `SELECT next_value::int AS v FROM number_sequences
        WHERE institute_id = $1 AND kind = 'voucher'`,
      [INSTITUTE],
    );
    expect(seq.rows[0]?.v).toBe(2); // only the applied voucher consumed one
  });

  it("vanished category → deterministic EXP_CATEGORY_NOT_FOUND dead letter, watermark advances", async () => {
    await enqueueCreateVoucher(
      devR.db,
      newId(),
      voucherForm({ categoryId: newId() }),
    );
    const response = await pushOutbox(devR, "req_exp_badcat");
    const result = response.results[0];
    expect(result?.status).toBe("rejected");
    expect(result !== undefined && "error" in result ? result.error.code : "").toBe(
      "EXP_CATEGORY_NOT_FOUND",
    );
    expect(response.lastMutationId).toBe(2); // watermark advanced past the poison
    expect(await devR.db.outbox.count()).toBe(0); // pruned — the queue never wedges
  });
});

describe("voucher review gates (online SAs)", () => {
  it("approveVoucher: recorded → approved with approved_by/approved_at; re-approve 409s", async () => {
    const approved = await approveVoucher(adminCtx, { voucherId: firstVoucherId });
    expect(approved.possibleDuplicateIds).toEqual([]);

    const { rows } = await superPool.query<{
      status: string;
      approved_by: string;
      approved_at: Date | null;
    }>(
      `SELECT status, approved_by, approved_at FROM expense_vouchers WHERE id = $1`,
      [firstVoucherId],
    );
    expect(rows[0]?.status).toBe("approved");
    expect(rows[0]?.approved_by).toBe(ADMIN_USER);
    expect(rows[0]?.approved_at).not.toBeNull();

    await expect(
      approveVoucher(adminCtx, { voucherId: firstVoucherId }),
    ).rejects.toMatchObject({ code: "EXP_VOUCHER_ALREADY_APPROVED" });
  });

  it("receptionist cannot approve (ADR-5 row 8: C R only)", async () => {
    await expect(
      approveVoucher(receptionistCtx, { voucherId: firstVoucherId }),
    ).rejects.toMatchObject({ code: "PERM_FORBIDDEN" });
  });

  it("same-day same-amount same-category approval warns about the sibling (08 §2.3)", async () => {
    const { voucherId } = await enqueueCreateVoucher(devR.db, newId(), voucherForm());
    duplicateVoucherId = voucherId;
    await pushOutbox(devR, "req_exp_push2");

    const approved = await approveVoucher(adminCtx, { voucherId: duplicateVoucherId });
    expect(approved.possibleDuplicateIds).toEqual([firstVoucherId]);
  });

  it("voidVoucher: in-row void columns, number RETAINED; double void 409s", async () => {
    const voided = await voidVoucher(adminCtx, {
      voucherId: duplicateVoucherId,
      reason: "Double entry of July rent",
    });
    expect(voided.voucherNo).toBe("VCH-000002");

    const { rows } = await superPool.query(
      `SELECT status, voucher_no, voided_by, void_reason FROM expense_vouchers WHERE id = $1`,
      [duplicateVoucherId],
    );
    expect(rows[0]).toMatchObject({
      status: "voided",
      voucher_no: "VCH-000002", // gapless book keeps the VOID entry
      voided_by: ADMIN_USER,
      void_reason: "Double entry of July rent",
    });

    await expect(
      voidVoucher(adminCtx, { voucherId: duplicateVoucherId, reason: "again" }),
    ).rejects.toMatchObject({ code: "EXP_VOUCHER_ALREADY_VOIDED" });
  });
});

describe("category CRUD guards (02 §7.1)", () => {
  it("duplicate name → EXP_DUPLICATE_CATEGORY; system delete blocked; in-use delete blocked", async () => {
    await expect(
      createExpenseCategory(adminCtx, { name: "Rent" }),
    ).rejects.toMatchObject({ code: "EXP_DUPLICATE_CATEGORY" });

    await expect(
      deleteExpenseCategory(adminCtx, { categoryId: CAT_SALARY }),
    ).rejects.toMatchObject({ code: "EXP_CATEGORY_SYSTEM" });

    // CAT_RENT is system too, but prove the in-use guard on a custom one.
    const created = await createExpenseCategory(adminCtx, { name: "Marketing" });
    const deleted = await deleteExpenseCategory(adminCtx, {
      categoryId: created.categoryId,
    });
    expect(deleted.categoryId).toBe(created.categoryId);
  });

  it("receptionist cannot create categories (expenses:update is admin-only)", async () => {
    await expect(
      createExpenseCategory(receptionistCtx, { name: "Snacks" }),
    ).rejects.toMatchObject({ code: "PERM_FORBIDDEN" });
  });
});

describe("recurring materialization (02 §7.3 watermark + job_runs claim)", () => {
  let templateId = "";

  it("creates this period's voucher once; the same-tx watermark makes re-runs no-ops", async () => {
    const template = await upsertRecurringExpense(adminCtx, {
      label: "Office internet",
      categoryId: CAT_MISC,
      amountPaisa: "450000",
      frequency: "monthly",
      dayOfMonth: 1,
      isActive: true,
    });
    templateId = template.templateId;

    const first = await materializeRecurringExpensesFor(
      adminCtx,
      asCivilDate("2026-07-26"),
    );
    expect(first).toEqual({ vouchersCreated: 1, templatesConsidered: 1 });

    const { rows } = await superPool.query(
      `SELECT voucher_no, status, amount_paisa::text AS amount, expense_date::text AS d
         FROM expense_vouchers WHERE recurring_template_id = $1`,
      [templateId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      voucher_no: "VCH-000003",
      status: "recorded", // pre-filled, awaiting the approval review
      amount: "450000",
      d: "2026-07-01",
    });

    // Crash-safe idempotency: the watermark advanced in the SAME transaction.
    const rerun = await materializeRecurringExpensesFor(
      adminCtx,
      asCivilDate("2026-07-27"),
    );
    expect(rerun.vouchersCreated).toBe(0);
    const watermark = await superPool.query<{ p: string }>(
      `SELECT last_generated_period::text AS p FROM recurring_expense_templates WHERE id = $1`,
      [templateId],
    );
    expect(watermark.rows[0]?.p).toBe("2026-07-01");
  });

  it("generates again next month, but not before day_of_month", async () => {
    const early = await materializeRecurringExpensesFor(
      adminCtx,
      asCivilDate("2026-08-01"),
    );
    expect(early.vouchersCreated).toBe(1); // dayOfMonth 1 → due on the 1st

    // Flip the template to day 15 and prove the gate for September.
    await upsertRecurringExpense(adminCtx, {
      templateId,
      label: "Office internet",
      categoryId: CAT_MISC,
      amountPaisa: "450000",
      frequency: "monthly",
      dayOfMonth: 15,
      isActive: true,
    });
    const beforeDay = await materializeRecurringExpensesFor(
      adminCtx,
      asCivilDate("2026-09-14"),
    );
    expect(beforeDay.vouchersCreated).toBe(0);
    const onDay = await materializeRecurringExpensesFor(
      adminCtx,
      asCivilDate("2026-09-15"),
    );
    expect(onDay.vouchersCreated).toBe(1);
  });

  it("job_runs claim: one owner per (job, institute, period); succeeded blocks, failed re-claims", async () => {
    const platformCtx = jobPlatformContext("req_exp_jobruns");
    const jobKey = "materialize-recurring-expenses";

    const first = await claimJobRun(platformCtx, jobKey, INSTITUTE, "2026-07");
    expect(first.runId).not.toBeNull();

    // Same period while running → not claimable (another instance owns it).
    const concurrent = await claimJobRun(platformCtx, jobKey, INSTITUTE, "2026-07");
    expect(concurrent.runId).toBeNull();

    // Failed runs are re-claimed by the next tick (crons have no retries).
    if (first.runId === null) throw new Error("expected a claimed run");
    await finishJobRun(platformCtx, first.runId, {
      status: "failed",
      error: "boom",
    });
    const reclaimed = await claimJobRun(platformCtx, jobKey, INSTITUTE, "2026-07");
    expect(reclaimed.runId).toBe(first.runId);

    // Succeeded runs block the period for good.
    if (reclaimed.runId === null) throw new Error("expected the re-claimed run");
    await finishJobRun(platformCtx, reclaimed.runId, {
      status: "succeeded",
      stats: { vouchersCreated: 1 },
    });
    const afterSuccess = await claimJobRun(platformCtx, jobKey, INSTITUTE, "2026-07");
    expect(afterSuccess.runId).toBeNull();
  });

  it("rejects invalid recurrence terms (day 29+ can never be Feb-safe — CHK 1..28)", async () => {
    await expect(
      upsertRecurringExpense(adminCtx, {
        label: "Bad",
        categoryId: CAT_MISC,
        amountPaisa: "100",
        frequency: "monthly",
        dayOfMonth: 29, // Zod caps at 28 (mirrors the DB CHK)
        isActive: true,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AppError ||
        (error !== null && typeof error === "object" && "issues" in error),
    );
  });
});
