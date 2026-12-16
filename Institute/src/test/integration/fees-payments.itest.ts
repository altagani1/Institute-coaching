import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  formatProvisionalNo,
  PushRequestSchema,
  type PushRequest,
  type PushResponse,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import {
  FEES_RECORD_PAYMENT,
  RecordPaymentArgsSchema,
  RecordPaymentEffectsSchema,
  recordPaymentEntityIds,
  type RecordPaymentArgs,
} from "@/features/fees/schemas/payments";
import { isProvisionalReceipt } from "@/features/fees/schemas/receipt";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import type { TenantContext } from "@/server/db/tenant";
import { renderPdfToBuffer } from "@/server/pdf/render";
import { ReceiptDocument } from "@/server/pdf/templates/receipt";
import {
  resolveHeldPayment,
  voidPayment,
} from "@/server/services/fees/payments";
import { loadReceiptData } from "@/server/services/fees/receipts";
import { registerDevice } from "@/server/services/sync/device";
import { applyPush } from "@/server/services/sync/push";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * PAYMENTS CORE end-to-end over the real rig (testcontainers Postgres,
 * committed migrations, `app_runtime` + RLS live) — the Stage-E money gate
 * (roadmap step 44). Proves sync-decision §6 + 08 §1.6–§1.12 EXACTLY:
 *
 * - happy path: gapless receipt + binding allocation order + effects;
 * - idempotent replay: same (deviceId, mutationId) → stored result verbatim
 *   (SAME receipt number); same paymentId under a new mutation id → no
 *   second charge;
 * - cross-device duplicate → `held`: persisted, NO receipt consumed, NO
 *   allocations (sequence unchanged);
 * - resolveHeld confirm → NEXT gapless number at confirmation; reject →
 *   voided, never numbered, money row retained;
 * - void → compensating row, receipt retained, allocations removed, invoices
 *   reopen;
 * - closed-period policy: captured-before-close cash applies (never reject
 *   cash facts, 08 §1.12); dated-into-a-closed-month capture rejects
 *   `FEE_PERIOD_CLOSED` and dead-letters;
 * - authz re-check at replay (teachers cannot collect);
 * - GAPLESSNESS under 10 CONCURRENT devices (serializable retries riding the
 *   client resend loop): distinct contiguous receipt numbers, no gaps;
 * - receipt PDF renders from the same data model (official / provisional /
 *   VOID variants);
 * - final ledger audit: the receipt book is contiguous 1..N with voided
 *   receipts still in the book.
 *
 * Tests are ORDER-DEPENDENT (device watermarks + the receipt book are the
 * running fixture); vitest runs them serially within this file.
 */

const INSTITUTE = "0197c900-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c900-0000-7000-8000-0000000000e1";
const REC_USER = "0197c900-0000-7000-8000-0000000000e2";
const TEACHER_USER = "0197c900-0000-7000-8000-0000000000e3";

const SESSION = "0197c900-0000-7000-8000-0000000000a1";
const BATCH = "0197c900-0000-7000-8000-0000000000b1";
const CLS = "0197c900-0000-7000-8000-0000000000c1";
const SEC = "0197c900-0000-7000-8000-0000000000c2";

const S1 = "0197c900-0000-7000-8000-0000000000d1"; // allocation-order persona
const S2 = "0197c900-0000-7000-8000-0000000000d2"; // duplicate/held persona
const S3 = "0197c900-0000-7000-8000-0000000000d3"; // concurrency persona
const S4 = "0197c900-0000-7000-8000-0000000000d4"; // closed-period persona
const ENR1 = "0197c900-0000-7000-8000-0000000000d5";
const ENR2 = "0197c900-0000-7000-8000-0000000000d6";
const ENR3 = "0197c900-0000-7000-8000-0000000000d7";

const INV1 = "0197c900-0000-7000-8000-0000000000f1"; // S1, due 2026-06-10, net 1000_00
const INV2 = "0197c900-0000-7000-8000-0000000000f2"; // S1, due 2026-07-10, net 800_00
const INV3 = "0197c900-0000-7000-8000-0000000000f3"; // S2, due 2026-07-10, net 500_00
const INV4 = "0197c900-0000-7000-8000-0000000000f4"; // S3, due 2026-07-10, net 40000_00

const FIX_HLC = "0000000000000-0000-FIX";
const BUILD = "2026.07.26-1";
const SCHEMA = 2;
const T0 = Date.parse("2026-07-26T08:00:00.000Z");

let superPool: Pool;

/* -------------------------------------------------------------------------- *
 * Simulated devices (hand-built wire batches — sync.itest.ts pattern)
 * -------------------------------------------------------------------------- */

interface SimDevice {
  reg: RegisterDeviceResponse;
  token: DeviceTokenContext;
  nextMutationId: number;
  localSeq: number;
  hlcTick: number;
}

function tokenFor(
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
    sessionId: "sess-fees",
    jti: "jti-fees",
  };
}

async function simDevice(
  userId: string,
  role: DeviceTokenContext["role"],
  requestId: string,
): Promise<SimDevice> {
  const reg = await registerDevice(
    tokenFor(userId, role),
    { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
    requestId,
  );
  return {
    reg,
    token: tokenFor(userId, role, reg.deviceId),
    nextMutationId: 1,
    localSeq: 0,
    hlcTick: 0,
  };
}

function deviceHlc(device: SimDevice): string {
  device.hlcTick += 1;
  return encodeHlc({
    physical: T0 + device.hlcTick * 1_000,
    logical: 0,
    deviceId: device.reg.deviceCode,
  });
}

function paymentArgs(
  device: SimDevice,
  overrides: Partial<RecordPaymentArgs> & { studentId: string },
): RecordPaymentArgs {
  device.localSeq += 1;
  return RecordPaymentArgsSchema.parse({
    paymentId: newId(),
    amountPaisa: "100000",
    method: "cash",
    collectedAt: "2026-07-26T09:00:00.000Z",
    provisionalNo: formatProvisionalNo(device.reg.deviceCode, device.localSeq),
    ...overrides,
  });
}

function paymentPush(
  device: SimDevice,
  args: RecordPaymentArgs,
  mutationId?: number,
  hlc?: string,
): PushRequest {
  const id = mutationId ?? device.nextMutationId;
  if (mutationId === undefined) device.nextMutationId += 1;
  return PushRequestSchema.parse({
    deviceId: device.reg.deviceId,
    schemaVersion: SCHEMA,
    clientBuild: BUILD,
    mutations: [
      {
        mutationId: id,
        type: FEES_RECORD_PAYMENT,
        opSchema: 1,
        hlc: hlc ?? deviceHlc(device),
        args,
        entityIds: recordPaymentEntityIds(args),
        enqueuedAt: new Date(T0).toISOString(),
      },
    ],
  });
}

function firstResult(response: PushResponse): PushResponse["results"][number] {
  const result = response.results[0];
  if (result === undefined) throw new Error("push returned no results");
  return result;
}

function effectsOf(response: PushResponse): Record<string, unknown> {
  const result = firstResult(response);
  return "effects" in result ? (result.effects ?? {}) : {};
}

function adminCtx(requestId: string): TenantContext {
  return { instituteId: INSTITUTE, userId: ADMIN_USER, role: "admin", requestId };
}

async function receiptSequenceNext(): Promise<bigint> {
  const rows = await superPool.query<{ next_value: string }>(
    "SELECT next_value FROM number_sequences WHERE institute_id = $1 AND kind = 'receipt'",
    [INSTITUTE],
  );
  return BigInt(rows.rows[0]?.next_value ?? "0");
}

/* -------------------------------------------------------------------------- *
 * Fixtures
 * -------------------------------------------------------------------------- */

let devA: SimDevice; // receptionist — S1 flows
let devB: SimDevice; // receptionist — first S2 payment
let devC: SimDevice; // receptionist — S2 duplicate (held→confirm)
let devD: SimDevice; // receptionist — S2 duplicate (held→reject)
let devE: SimDevice; // receptionist — closed-period + not-found rejects
let devT: SimDevice; // teacher — authz reject

// Ordered-test running state.
let payment1: RecordPaymentArgs; // S1 RCP-000001 (later voided)
let payment1Receipt = "";
let payment2: RecordPaymentArgs; // S1 pinned RCP-000002
let heldPaymentC: RecordPaymentArgs; // S2 held → confirmed RCP-000004
let heldPaymentD: RecordPaymentArgs; // S2 held → rejected (never numbered)

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  // 10 truly concurrent pushes: each pins an advisory-lock connection PLUS a
  // per-mutation transaction connection (see client.ts poolMax note).
  process.env.PG_POOL_MAX = "30";
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  process.env.MIN_CLIENT_SCHEMA ??= "2";

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Fees Institute', 'fees-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  // The gapless receipt book (provisioning parity: RCP-, pad 6).
  await superPool.query(
    `INSERT INTO number_sequences (institute_id, kind, prefix, next_value, pad_width)
     VALUES ($1, 'receipt', 'RCP-', 1, 6)`,
    [INSTITUTE],
  );

  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@fees.itest", "Admin"],
    [REC_USER, "receptionist", "rec@fees.itest", "Reception"],
    [TEACHER_USER, "teacher", "teacher@fees.itest", "Teacher"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }

  // Academic scaffolding for enrollments.
  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date,
                                    created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', $3, $3, 1, 1, $4)`,
    [SESSION, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO classes (id, institute_id, name, level_order, created_at, updated_at,
                          version, row_version, hlc)
     VALUES ($1, $2, 'Class 6', 6, $3, $3, 1, 2, $4)`,
    [CLS, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO sections (id, institute_id, class_id, name, created_at, updated_at,
                           version, row_version, hlc)
     VALUES ($1, $2, $3, 'A', $4, $4, 1, 3, $5)`,
    [SEC, INSTITUTE, CLS, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, created_at,
                          updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27 Morning', $4, $4, 1, 4, $5)`,
    [BATCH, INSTITUTE, SESSION, now, FIX_HLC],
  );

  let rowVersion = 5;
  for (const [id, name] of [
    [S1, "Ali Raza"],
    [S2, "Fatima Noor"],
    [S3, "Hamza Sheikh"],
    [S4, "Zara Ahmed"],
  ] as const) {
    await superPool.query(
      `INSERT INTO students (id, institute_id, full_name, gender, status, created_at,
                             updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'male', 'active', $4, $4, 1, $5, $6)`,
      [id, INSTITUTE, name, now, rowVersion++, FIX_HLC],
    );
  }
  for (const [id, studentId] of [
    [ENR1, S1],
    [ENR2, S2],
    [ENR3, S3],
  ] as const) {
    await superPool.query(
      `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id,
                                batch_id, status, created_at, updated_at, version,
                                row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $7, 1, $8, $9)`,
      [id, INSTITUTE, studentId, CLS, SEC, BATCH, now, rowVersion++, FIX_HLC],
    );
  }

  // Invoices: net = gross (no discounts/fines in fixtures).
  for (const [id, studentId, enrollmentId, invoiceNo, period, dueDate, net] of [
    [INV1, S1, ENR1, "INV-000001", "2026-06-01", "2026-06-10", 100_000n],
    [INV2, S1, ENR1, "INV-000002", "2026-07-01", "2026-07-10", 80_000n],
    [INV3, S2, ENR2, "INV-000003", "2026-07-01", "2026-07-10", 50_000n],
    [INV4, S3, ENR3, "INV-000004", "2026-07-01", "2026-07-10", 4_000_000n],
  ] as const) {
    await superPool.query(
      `INSERT INTO fee_invoices (id, institute_id, student_id, enrollment_id, invoice_no,
                                 period, due_date, gross_paisa, discount_paisa, fine_paisa,
                                 net_paisa, paid_paisa, status, created_at, updated_at,
                                 version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, $8, 0, 'issued', $9, $9, 1, $10, $11)`,
      [id, INSTITUTE, studentId, enrollmentId, invoiceNo, period, dueDate, net, now, rowVersion++, FIX_HLC],
    );
  }

  // May 2026 closed EARLY (mid-month) — the only shape under which a payment
  // can be DATED into an already-closed month (08 §1.11 guard bypass).
  await superPool.query(
    `INSERT INTO finance_periods (id, institute_id, period, status, closed_by, closed_at,
                                  created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-05-01', 'closed', $3, '2026-05-25T00:00:00Z', $4, $4, 1, $5, $6)`,
    [newId(), INSTITUTE, ADMIN_USER, now, rowVersion++, FIX_HLC],
  );

  devA = await simDevice(REC_USER, "receptionist", "req_devA");
  devB = await simDevice(REC_USER, "receptionist", "req_devB");
  devC = await simDevice(REC_USER, "receptionist", "req_devC");
  devD = await simDevice(REC_USER, "receptionist", "req_devD");
  devE = await simDevice(REC_USER, "receptionist", "req_devE");
  devT = await simDevice(TEACHER_USER, "teacher", "req_devT");
});

afterAll(async () => {
  await superPool.end();
});

/* -------------------------------------------------------------------------- *
 * 1. Happy path
 * -------------------------------------------------------------------------- */

describe("happy path: receipt + allocation engine", () => {
  it("allocates a gapless receipt and applies the binding allocation order", async () => {
    payment1 = paymentArgs(devA, { studentId: S1, amountPaisa: "120000" });
    const response = await applyPush(devA.token, paymentPush(devA, payment1), "req_p1");

    const result = firstResult(response);
    expect(result.status).toBe("applied");
    const effects = RecordPaymentEffectsSchema.parse(effectsOf(response));
    payment1Receipt = effects.receiptNo;
    expect(effects.receiptNo).toBe("RCP-000001");

    // Oldest due first: INV1 (June, 1000.00) fully, INV2 (July) partially.
    expect(effects.allocations.map((a) => [a.invoiceId, a.amountPaisa])).toEqual([
      [INV1, "100000"],
      [INV2, "20000"],
    ]);
    expect(effects.invoiceStatuses[INV1]).toEqual({
      status: "paid",
      paidPaisa: "100000",
    });
    expect(effects.invoiceStatuses[INV2]).toEqual({
      status: "partially_paid",
      paidPaisa: "20000",
    });
    expect(effects.creditRemainderPaisa).toBe("0");

    const row = await superPool.query(
      `SELECT status, receipt_no, provisional_receipt_no, amount_paisa::text AS amount,
              device_id, recorded_at
         FROM fee_payments WHERE id = $1`,
      [payment1.paymentId],
    );
    expect(row.rows[0]).toMatchObject({
      status: "confirmed",
      receipt_no: "RCP-000001",
      provisional_receipt_no: payment1.provisionalNo,
      amount: "120000",
      device_id: devA.reg.deviceId,
    });

    const audit = await superPool.query(
      `SELECT source FROM audit_logs
        WHERE institute_id = $1 AND action = 'fees.payment.recorded' AND entity_id = $2`,
      [INSTITUTE, payment1.paymentId],
    );
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0]).toMatchObject({ source: "sync" });
  });

  it("replays (deviceId, mutationId) with the SAME receipt number, no second charge", async () => {
    // Blind resend of mutation 1 — the interrupted-push case (sync §9).
    const response = await applyPush(
      devA.token,
      paymentPush(devA, payment1, 1, encodeHlc({ physical: T0 + 1_000, logical: 0, deviceId: devA.reg.deviceCode })),
      "req_p1_replay",
    );
    const result = firstResult(response);
    expect(result.status).toBe("skipped");
    const effects = RecordPaymentEffectsSchema.parse(effectsOf(response));
    expect(effects.receiptNo).toBe("RCP-000001");

    const count = await superPool.query(
      "SELECT count(*)::int AS n FROM fee_payments WHERE id = $1",
      [payment1.paymentId],
    );
    expect(count.rows[0]).toEqual({ n: 1 });
    expect(await receiptSequenceNext()).toBe(2n);
  });

  it("replays the same paymentId under a NEW mutation id without a second charge", async () => {
    const response = await applyPush(
      devA.token,
      paymentPush(devA, payment1), // mutationId 2, same client payment UUID
      "req_p1_reenqueue",
    );
    const result = firstResult(response);
    expect(result.status).toBe("applied");
    const effects = effectsOf(response);
    expect(effects["alreadyExisted"]).toBe(true);
    expect(effects["receiptNo"]).toBe("RCP-000001");

    const count = await superPool.query(
      "SELECT count(*)::int AS n FROM fee_payments WHERE student_id = $1",
      [S1],
    );
    expect(count.rows[0]).toEqual({ n: 1 });
    expect(await receiptSequenceNext()).toBe(2n);
  });

  it("pins the cashier-chosen invoice first; surplus stays as derived credit", async () => {
    payment2 = paymentArgs(devA, {
      studentId: S1,
      amountPaisa: "70000",
      intendedInvoiceId: INV2,
    });
    const response = await applyPush(devA.token, paymentPush(devA, payment2), "req_p2");
    const effects = RecordPaymentEffectsSchema.parse(effectsOf(response));
    expect(effects.receiptNo).toBe("RCP-000002");
    // INV2 remainder was 600.00 — pinned first; INV1 already settled; the
    // 100.00 surplus allocates NOWHERE (advance credit, 02 §6.6).
    expect(effects.allocations).toEqual([
      { id: effects.allocations[0]?.id, invoiceId: INV2, amountPaisa: "60000" },
    ]);
    expect(effects.invoiceStatuses[INV2]).toEqual({
      status: "paid",
      paidPaisa: "80000",
    });
    expect(effects.creditRemainderPaisa).toBe("10000");

    // Derived credit: Σ confirmed payments − Σ allocations (NO credits table).
    const derived = await superPool.query<{ credit: string }>(
      `SELECT ((SELECT coalesce(sum(amount_paisa), 0) FROM fee_payments
                 WHERE student_id = $1 AND status = 'confirmed')
             - (SELECT coalesce(sum(pa.amount_paisa), 0) FROM payment_allocations pa
                 JOIN fee_payments p ON p.id = pa.payment_id
                 WHERE p.student_id = $1))::text AS credit`,
      [S1],
    );
    expect(derived.rows[0]?.credit).toBe("10000");
  });

  it("re-verifies authz at replay: a teacher device cannot collect", async () => {
    const args = paymentArgs(devT, { studentId: S1, amountPaisa: "5000" });
    const response = await applyPush(devT.token, paymentPush(devT, args), "req_teacher");
    const result = firstResult(response);
    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.error.code).toBe("PERM_FORBIDDEN");
    expect(await receiptSequenceNext()).toBe(3n); // nothing consumed
  });
});

/* -------------------------------------------------------------------------- *
 * 2. Held duplicates (sync §6 G1) + resolution (08 §1.10)
 * -------------------------------------------------------------------------- */

describe("cross-device duplicates: held, no receipt consumed", () => {
  it("first device's payment applies; same student+amount from another device holds", async () => {
    const first = paymentArgs(devB, { studentId: S2, amountPaisa: "50000" });
    const firstResponse = await applyPush(devB.token, paymentPush(devB, first), "req_dupA");
    expect(firstResult(firstResponse).status).toBe("applied");
    expect(RecordPaymentEffectsSchema.parse(effectsOf(firstResponse)).receiptNo).toBe(
      "RCP-000003",
    );

    const sequenceBefore = await receiptSequenceNext();
    heldPaymentC = paymentArgs(devC, { studentId: S2, amountPaisa: "50000" });
    const heldResponse = await applyPush(
      devC.token,
      paymentPush(devC, heldPaymentC),
      "req_dupB",
    );
    const held = firstResult(heldResponse);
    expect(held.status).toBe("held");
    expect(held.status === "held" && held.reason).toBe("FEE_POSSIBLE_DUPLICATE");

    const row = await superPool.query(
      `SELECT status, receipt_no, held_reason, provisional_receipt_no
         FROM fee_payments WHERE id = $1`,
      [heldPaymentC.paymentId],
    );
    expect(row.rows[0]).toMatchObject({
      status: "held",
      receipt_no: null,
      held_reason: "FEE_POSSIBLE_DUPLICATE",
      provisional_receipt_no: heldPaymentC.provisionalNo,
    });
    const allocations = await superPool.query(
      "SELECT count(*)::int AS n FROM payment_allocations WHERE payment_id = $1",
      [heldPaymentC.paymentId],
    );
    expect(allocations.rows[0]).toEqual({ n: 0 });
    // THE gapless guarantee: a held payment consumes NO receipt number.
    expect(await receiptSequenceNext()).toBe(sequenceBefore);
  });

  it("replaying the held mutation returns held again (no state change)", async () => {
    const response = await applyPush(
      devC.token,
      paymentPush(devC, heldPaymentC, 1, encodeHlc({ physical: T0 + 1_000, logical: 0, deviceId: devC.reg.deviceCode })),
      "req_dupB_replay",
    );
    const result = firstResult(response);
    expect(result.status).toBe("held");
    expect(await receiptSequenceNext()).toBe(4n);
  });

  it("resolveHeldPayment(confirm) allocates the NEXT number at confirmation", async () => {
    const resolved = await resolveHeldPayment(adminCtx("req_confirm"), {
      paymentId: heldPaymentC.paymentId,
      resolution: "confirm",
      note: "Guardian confirms both instalments were real",
    });
    expect(resolved.receiptNo).toBe("RCP-000004");
    // INV3 was settled by the first payment — the confirmed duplicate is
    // pure advance credit; nothing allocates.
    expect(resolved.allocations).toEqual([]);
    expect(resolved.creditRemainderPaisa).toBe("50000");

    const row = await superPool.query(
      `SELECT status, receipt_no, held_resolved_by FROM fee_payments WHERE id = $1`,
      [heldPaymentC.paymentId],
    );
    expect(row.rows[0]).toMatchObject({
      status: "confirmed",
      receipt_no: "RCP-000004",
      held_resolved_by: ADMIN_USER,
    });
  });

  it("resolveHeldPayment(reject) voids without EVER numbering (no gap)", async () => {
    heldPaymentD = paymentArgs(devD, { studentId: S2, amountPaisa: "50000" });
    const heldResponse = await applyPush(devD.token, paymentPush(devD, heldPaymentD), "req_dupC");
    expect(firstResult(heldResponse).status).toBe("held");

    const sequenceBefore = await receiptSequenceNext();
    const resolved = await resolveHeldPayment(adminCtx("req_reject"), {
      paymentId: heldPaymentD.paymentId,
      resolution: "reject",
      note: "Same cash counted twice at handover",
    });
    expect(resolved.receiptNo).toBeUndefined();
    expect(resolved.allocations).toEqual([]);

    const row = await superPool.query(
      `SELECT p.status, p.receipt_no, v.reason
         FROM fee_payments p LEFT JOIN payment_voids v ON v.payment_id = p.id
        WHERE p.id = $1`,
      [heldPaymentD.paymentId],
    );
    // Money never deleted: the fact survives as a voided, never-numbered row.
    expect(row.rows[0]).toMatchObject({
      status: "voided",
      receipt_no: null,
      reason: "Same cash counted twice at handover",
    });
    expect(await receiptSequenceNext()).toBe(sequenceBefore);

    await expect(
      resolveHeldPayment(adminCtx("req_reject2"), {
        paymentId: heldPaymentD.paymentId,
        resolution: "confirm",
      }),
    ).rejects.toMatchObject({ code: "FEE_HOLD_ALREADY_RESOLVED" });
  });
});

/* -------------------------------------------------------------------------- *
 * 3. Void (08 §1.12, 02 §6.7)
 * -------------------------------------------------------------------------- */

describe("voidPayment: compensating row, allocations reversed, invoices reopen", () => {
  it("keeps the payment row + receipt number and reverts invoice denormalization", async () => {
    const voided = await voidPayment(adminCtx("req_void"), {
      paymentId: payment1.paymentId,
      reason: "Cashier keyed the wrong student",
    });
    expect(voided.receiptNo).toBe(payment1Receipt);
    expect(voided.reopenedInvoices).toEqual([
      { invoiceId: INV1, status: "issued", paidPaisa: "0" },
      // INV2 keeps payment2's 600.00 allocation.
      { invoiceId: INV2, status: "partially_paid", paidPaisa: "60000" },
    ]);

    const payment = await superPool.query(
      `SELECT p.status, p.receipt_no, v.reason, v.approved_by
         FROM fee_payments p JOIN payment_voids v ON v.payment_id = p.id
        WHERE p.id = $1`,
      [payment1.paymentId],
    );
    expect(payment.rows[0]).toMatchObject({
      status: "voided",
      receipt_no: "RCP-000001", // retained — the book shows a VOID entry
      reason: "Cashier keyed the wrong student",
      approved_by: ADMIN_USER,
    });

    const allocations = await superPool.query(
      "SELECT count(*)::int AS n FROM payment_allocations WHERE payment_id = $1",
      [payment1.paymentId],
    );
    expect(allocations.rows[0]).toEqual({ n: 0 });

    const invoices = await superPool.query(
      `SELECT id, status, paid_paisa::text AS paid FROM fee_invoices
        WHERE id = ANY($1::uuid[]) ORDER BY invoice_no`,
      [[INV1, INV2]],
    );
    expect(invoices.rows).toEqual([
      { id: INV1, status: "issued", paid: "0" },
      { id: INV2, status: "partially_paid", paid: "60000" },
    ]);
  });

  it("double void rejects with FEE_RECEIPT_ALREADY_VOIDED", async () => {
    await expect(
      voidPayment(adminCtx("req_void2"), {
        paymentId: payment1.paymentId,
        reason: "again",
      }),
    ).rejects.toMatchObject({ code: "FEE_RECEIPT_ALREADY_VOIDED", status: 409 });
  });

  it("held payments cannot be voided directly (resolution owns them)", async () => {
    // Fresh held row: devE pays S2's magic 500.00 from yet another device.
    const args = paymentArgs(devE, { studentId: S2, amountPaisa: "50000" });
    const response = await applyPush(devE.token, paymentPush(devE, args), "req_dupE");
    expect(firstResult(response).status).toBe("held");
    await expect(
      voidPayment(adminCtx("req_voidheld"), { paymentId: args.paymentId, reason: "x" }),
    ).rejects.toMatchObject({ code: "FEE_PAYMENT_HELD" });
    // Leave it resolved so the final book audit sees no unresolved holds.
    await resolveHeldPayment(adminCtx("req_resolveE"), {
      paymentId: args.paymentId,
      resolution: "reject",
      note: "triplicate",
    });
  });
});

/* -------------------------------------------------------------------------- *
 * 4. Closed-period policy (08 §1.11/§1.12)
 * -------------------------------------------------------------------------- */

describe("closed finance periods", () => {
  it("cash captured BEFORE the close applies normally (never reject cash facts)", async () => {
    const args = paymentArgs(devE, {
      studentId: S4,
      amountPaisa: "30000",
      collectedAt: "2026-05-20T10:00:00.000Z", // before closed_at 2026-05-25
    });
    const response = await applyPush(devE.token, paymentPush(devE, args), "req_crossperiod");
    const result = firstResult(response);
    expect(result.status).toBe("applied");
    const effects = RecordPaymentEffectsSchema.parse(effectsOf(response));
    expect(effects.receiptNo).toBe("RCP-000005");
    expect(effects.allocations).toEqual([]); // S4 has no invoices — advance credit
  });

  it("a payment DATED into an already-closed month rejects FEE_PERIOD_CLOSED", async () => {
    const sequenceBefore = await receiptSequenceNext();
    const args = paymentArgs(devE, {
      studentId: S4,
      amountPaisa: "40000",
      collectedAt: "2026-05-28T10:00:00.000Z", // after closed_at 2026-05-25
    });
    const response = await applyPush(devE.token, paymentPush(devE, args), "req_closed");
    const result = firstResult(response);
    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.error.code).toBe("FEE_PERIOD_CLOSED");

    // Deterministic reject → dead letter + watermark advance; nothing stored.
    const deadLetter = await superPool.query(
      `SELECT error_code FROM sync_dead_letters
        WHERE institute_id = $1 AND device_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [INSTITUTE, devE.reg.deviceId],
    );
    expect(deadLetter.rows[0]).toMatchObject({ error_code: "FEE_PERIOD_CLOSED" });
    const row = await superPool.query(
      "SELECT count(*)::int AS n FROM fee_payments WHERE id = $1",
      [args.paymentId],
    );
    expect(row.rows[0]).toEqual({ n: 0 });
    expect(await receiptSequenceNext()).toBe(sequenceBefore);
  });

  it("unknown student rejects deterministically without consuming a number", async () => {
    const sequenceBefore = await receiptSequenceNext();
    const args = paymentArgs(devE, {
      studentId: newId(),
      amountPaisa: "10000",
    });
    const response = await applyPush(devE.token, paymentPush(devE, args), "req_nostudent");
    const result = firstResult(response);
    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.error.code).toBe(
      "FEE_STUDENT_NOT_FOUND",
    );
    expect(await receiptSequenceNext()).toBe(sequenceBefore);
  });
});

/* -------------------------------------------------------------------------- *
 * 5. Gaplessness under concurrency — THE money proof (roadmap step 44)
 * -------------------------------------------------------------------------- */

describe("10 concurrent devices, one student", () => {
  it("every payment lands with a distinct receipt; the book stays contiguous", async () => {
    const sequenceBefore = await receiptSequenceNext(); // 6n
    const devices = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        simDevice(REC_USER, "receptionist", `req_conc_reg_${i}`),
      ),
    );
    // Distinct amounts per device (duplicate detection keys on amount).
    const payloads = devices.map((device, i) => ({
      device,
      args: paymentArgs(device, {
        studentId: S3,
        amountPaisa: String((i + 1) * 100_000), // Rs 1,000 … Rs 10,000
      }),
    }));

    // Client resend loop: SERIALIZABLE losers retry (the push core already
    // retries 40001 up to 4 attempts; exhaustion surfaces as a transient the
    // outbox resends — sync §9 "blind resend is safe").
    let pending = payloads.map((payload) => ({
      ...payload,
      push: paymentPush(payload.device, payload.args, 1),
    }));
    const receipts: string[] = [];
    let rounds = 0;
    let transientRetries = 0;
    while (pending.length > 0 && rounds < 12) {
      rounds += 1;
      const settled = await Promise.allSettled(
        pending.map((p, i) =>
          applyPush(p.device.token, p.push, `req_conc_${rounds}_${i}`),
        ),
      );
      const stillPending: typeof pending = [];
      settled.forEach((outcome, i) => {
        const payload = pending[i];
        if (payload === undefined) return;
        if (outcome.status === "rejected") {
          transientRetries += 1;
          stillPending.push(payload); // blind resend — idempotent by design
          return;
        }
        const result = firstResult(outcome.value);
        expect(["applied", "skipped"]).toContain(result.status);
        const effects = RecordPaymentEffectsSchema.parse(effectsOf(outcome.value));
        receipts.push(effects.receiptNo);
      });
      pending = stillPending;
    }

    expect(pending).toHaveLength(0);
    expect(receipts).toHaveLength(10);
    expect(new Set(receipts).size).toBe(10);

    // Contiguity: exactly the next 10 numbers, no gaps, in SOME order.
    const start = Number(sequenceBefore);
    const expected = Array.from(
      { length: 10 },
      (_, i) => `RCP-${String(start + i).padStart(6, "0")}`,
    );
    expect([...receipts].sort()).toEqual(expected);
    expect(await receiptSequenceNext()).toBe(sequenceBefore + 10n);
    // transientRetries > 0 on contended runs — recorded for the gate report;
    // correctness must not depend on the scheduler either way.
    expect(transientRetries).toBeGreaterThanOrEqual(0);

    // Invoice denormalization is exact under contention.
    const invoice = await superPool.query(
      `SELECT status, paid_paisa::text AS paid FROM fee_invoices WHERE id = $1`,
      [INV4],
    );
    expect(invoice.rows[0]).toEqual({ status: "paid", paid: "4000000" });
    const sums = await superPool.query(
      `SELECT coalesce(sum(pa.amount_paisa), 0)::text AS allocated,
              (SELECT coalesce(sum(amount_paisa), 0) FROM fee_payments
                WHERE student_id = $1 AND status = 'confirmed')::text AS confirmed
         FROM payment_allocations pa WHERE pa.invoice_id = $2`,
      [S3, INV4],
    );
    expect(sums.rows[0]).toEqual({ allocated: "4000000", confirmed: "5500000" });
    // Derived credit for S3 = 5,500,000 − 4,000,000.
  });
});

/* -------------------------------------------------------------------------- *
 * 6. Receipt PDF (08 §1.7) — official, provisional/held, VOID variants
 * -------------------------------------------------------------------------- */

describe("receipt rendering", () => {
  it("renders the official archival PDF from the shared data model", async () => {
    const data = await loadReceiptData(adminCtx("req_pdf1"), payment2.paymentId);
    expect(data).toMatchObject({
      instituteName: "Fees Institute",
      receiptNo: "RCP-000002",
      provisionalNo: payment2.provisionalNo,
      status: "confirmed",
      studentName: "Ali Raza",
      classLabel: "Class 6 · A · 2026-27 Morning",
      method: "cash",
      amountPaisa: 70_000n,
      creditRemainderPaisa: 10_000n,
    });
    expect(data.allocations).toEqual([
      { invoiceNo: "INV-000002", periodLabel: "July 2026 dues", amountPaisa: 60_000n },
    ]);
    expect(isProvisionalReceipt(data)).toBe(false);

    const pdf = await renderPdfToBuffer(
      ReceiptDocument({ data, generatedAt: new Date(T0) }),
    );
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1_000);
  });

  it("renders a voided, never-numbered payment as a provisional VOID document", async () => {
    const data = await loadReceiptData(adminCtx("req_pdf2"), heldPaymentD.paymentId);
    expect(data.receiptNo).toBeUndefined();
    expect(data.provisionalNo).toBe(heldPaymentD.provisionalNo);
    expect(data.status).toBe("voided");
    expect(data.voidReason).toBe("Same cash counted twice at handover");
    expect(isProvisionalReceipt(data)).toBe(true);

    const pdf = await renderPdfToBuffer(
      ReceiptDocument({ data, generatedAt: new Date(T0) }),
    );
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("404s unknown payments", async () => {
    await expect(
      loadReceiptData(adminCtx("req_pdf3"), newId()),
    ).rejects.toMatchObject({ code: "FEE_PAYMENT_NOT_FOUND", status: 404 });
  });
});

/* -------------------------------------------------------------------------- *
 * 7. The gapless book — final reconciliation (08 §1.10 invariant 4)
 * -------------------------------------------------------------------------- */

describe("receipt book audit", () => {
  it("receipt numbers are contiguous 1..N; voided receipts stay in the book", async () => {
    const next = await receiptSequenceNext();
    const issued = Number(next - 1n);
    expect(issued).toBe(15); // 5 sequential + 10 concurrent

    const rows = await superPool.query<{ receipt_no: string; status: string }>(
      `SELECT receipt_no, status FROM fee_payments
        WHERE institute_id = $1 AND receipt_no IS NOT NULL ORDER BY receipt_no`,
      [INSTITUTE],
    );
    expect(rows.rowCount).toBe(issued);
    const expected = Array.from(
      { length: issued },
      (_, i) => `RCP-${String(i + 1).padStart(6, "0")}`,
    );
    expect(rows.rows.map((r) => r.receipt_no)).toEqual(expected);
    // The voided RCP-000001 is still in the book (VOID entry, no gap).
    expect(rows.rows[0]).toEqual({ receipt_no: "RCP-000001", status: "voided" });

    // 08 §1.10 invariants over the whole run:
    const violations = await superPool.query(
      `SELECT count(*)::int AS n FROM (
         -- (1) invoice denormalization
         SELECT i.id FROM fee_invoices i
          WHERE i.institute_id = $1
            AND i.paid_paisa <> coalesce((SELECT sum(pa.amount_paisa)
                                            FROM payment_allocations pa
                                           WHERE pa.invoice_id = i.id), 0)
         UNION ALL
         -- (2) per-payment allocation bound
         SELECT p.id FROM fee_payments p
          WHERE p.institute_id = $1
            AND coalesce((SELECT sum(pa.amount_paisa) FROM payment_allocations pa
                           WHERE pa.payment_id = p.id), 0) > p.amount_paisa
         UNION ALL
         -- (3) no allocations on held/voided payments
         SELECT pa.id FROM payment_allocations pa
           JOIN fee_payments p ON p.id = pa.payment_id
          WHERE p.institute_id = $1 AND p.status <> 'confirmed'
       ) v`,
      [INSTITUTE],
    );
    expect(violations.rows[0]).toEqual({ n: 0 });

    // (5) no unresolved holds left behind by this suite.
    const holds = await superPool.query(
      "SELECT count(*)::int AS n FROM fee_payments WHERE institute_id = $1 AND status = 'held'",
      [INSTITUTE],
    );
    expect(holds.rows[0]).toEqual({ n: 0 });
  });
});
