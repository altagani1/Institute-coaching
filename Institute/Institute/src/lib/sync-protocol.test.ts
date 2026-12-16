import { describe, expect, it } from "vitest";
import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  BootstrapRequestSchema,
  BootstrapResponseSchema,
  CivilDateStringSchema,
  ControlBlockSchema,
  DEVICE_CODE_PATTERN,
  DeviceCodeSchema,
  DUPLICATE_PAYMENT_WINDOW_DAYS,
  formatProvisionalNo,
  HELD_REASONS,
  HlcStringSchema,
  IsoInstantSchema,
  KILL_SWITCH_LEVELS,
  MAX_CLOCK_SKEW_MS,
  MAX_RETRY_BACKOFF_MS,
  MUTATION_TYPE_PATTERN,
  MUTATION_TYPES,
  mutationType,
  MutationTypeSchema,
  OFFLINE_GRACE_DAYS,
  OP_SCHEMA_SUPPORTED_GENERATIONS,
  OutboxMutationSchema,
  PaisaStringSchema,
  PROVISIONAL_NO_PATTERN,
  PullRequestSchema,
  PullResponseSchema,
  PUSH_BATCH_MAX_BYTES,
  PUSH_BATCH_MAX_MUTATIONS,
  PUSH_RESULT_STATUSES,
  PushRequestSchema,
  PushResponseSchema,
  PushResultSchema,
  PULL_PAGE_LIMIT,
  RegisterDeviceRequestSchema,
  RegisterDeviceResponseSchema,
  rowVersionToBigInt,
  RowVersionStringSchema,
  SequenceGapDetailsSchema,
  SYNC_ERROR_CODES,
  SYNC_ERROR_HTTP_STATUS,
  SyncRowSchema,
  SyncTableNameSchema,
  toHlcString,
  TOMBSTONE_COMPACTION_MIN_DAYS,
  toRowVersionString,
  UPCONVERTER_MIN_RETENTION_DAYS,
  UpgradeRequiredDetailsSchema,
  UuidV7Schema,
  type OutboxMutation,
  type PullResponse,
  type PushRequest,
  type PushResponse,
} from "@/lib/sync-protocol";

// Canonical encoded HLC per src/lib/hlc.ts: `<millis13>-<counter4hex>-<device>`.
const HLC = encodeHlc({
  physical: 1_753_500_000_123,
  logical: 2,
  deviceId: "K7QX",
});
const UUID_V7 = "019f9e16-5c6b-7271-8860-b208990f45c3";
const UUID_V4 = "7f9adfe2-9b53-4f9a-8f18-1c1a63a3d3aa";
const DEVICE_ID = UUID_V7;

describe("primitives", () => {
  it("HlcStringSchema accepts exactly what encodeHlc produces", () => {
    expect(HlcStringSchema.parse(HLC)).toBe("1753500000123-0002-K7QX");
    expect(HlcStringSchema.parse(toHlcString({
      physical: 0,
      logical: 0xffff,
      deviceId: "A2B3",
    }))).toBe("0000000000000-ffff-A2B3");
  });

  it("HlcStringSchema rejects the spec-prose colon form and malformed input", () => {
    // sync-decision §3.1 prose shows ':' separators; the committed encodeHlc
    // ('-' separators) is the ratified wire encoding.
    expect(HlcStringSchema.safeParse("1753500000123:0002:K7QX").success).toBe(false);
    expect(HlcStringSchema.safeParse("").success).toBe(false);
    expect(HlcStringSchema.safeParse("123-0002-K7QX").success).toBe(false);
    expect(HlcStringSchema.safeParse("1753500000123-00ZZ-K7QX").success).toBe(false);
    expect(HlcStringSchema.safeParse(1753500000123).success).toBe(false);
  });

  it("UuidV7Schema accepts v7 (incl. newId()) and rejects v4", () => {
    expect(UuidV7Schema.safeParse(UUID_V7).success).toBe(true);
    expect(UuidV7Schema.safeParse(newId()).success).toBe(true);
    expect(UuidV7Schema.safeParse(UUID_V4).success).toBe(false);
  });

  it("CivilDateStringSchema validates real calendar days", () => {
    expect(CivilDateStringSchema.parse("2026-07-26")).toBe("2026-07-26");
    expect(CivilDateStringSchema.parse("2028-02-29")).toBe("2028-02-29"); // leap
    expect(CivilDateStringSchema.safeParse("2026-02-30").success).toBe(false);
    expect(CivilDateStringSchema.safeParse("26-07-2026").success).toBe(false);
    expect(CivilDateStringSchema.safeParse("2026-07-26T00:00:00Z").success).toBe(false);
  });

  it("RowVersionStringSchema is bigint-as-string, never a JSON number", () => {
    expect(RowVersionStringSchema.parse("184223")).toBe("184223");
    expect(RowVersionStringSchema.parse("0")).toBe("0");
    expect(RowVersionStringSchema.safeParse(184223).success).toBe(false);
    expect(RowVersionStringSchema.safeParse("-1").success).toBe(false);
    expect(RowVersionStringSchema.safeParse("1.5").success).toBe(false);
    expect(RowVersionStringSchema.safeParse("007").success).toBe(false); // no leading zeros
    expect(RowVersionStringSchema.safeParse("").success).toBe(false);
  });

  it("row_version helpers round-trip past Number.MAX_SAFE_INTEGER", () => {
    const big = 9_007_199_254_740_993n; // 2^53 + 1 — unrepresentable as number
    const wire = toRowVersionString(big);
    expect(wire).toBe("9007199254740993");
    expect(rowVersionToBigInt(RowVersionStringSchema.parse(wire))).toBe(big);
    expect(() => toRowVersionString(-1n)).toThrow(RangeError);
  });

  it("PaisaStringSchema accepts integer-paisa strings only", () => {
    expect(PaisaStringSchema.parse("350000")).toBe("350000");
    expect(PaisaStringSchema.parse("-500")).toBe("-500"); // adjustments/voids
    expect(PaisaStringSchema.safeParse("35.50").success).toBe(false);
    expect(PaisaStringSchema.safeParse(350000).success).toBe(false);
    expect(PaisaStringSchema.safeParse("Rs 3500").success).toBe(false);
  });

  it("DeviceCodeSchema is 4-char RFC 4648 base32", () => {
    expect(DeviceCodeSchema.parse("K7QX")).toBe("K7QX");
    expect(DeviceCodeSchema.parse("M2ZP")).toBe("M2ZP");
    expect(DeviceCodeSchema.safeParse("k7qx").success).toBe(false); // lowercase
    expect(DeviceCodeSchema.safeParse("K1QX").success).toBe(false); // '1' ∉ A-Z2-7
    expect(DeviceCodeSchema.safeParse("K7Q").success).toBe(false);
    expect(DeviceCodeSchema.safeParse("K7QXZ").success).toBe(false);
    expect(DEVICE_CODE_PATTERN.source).toBe("^[A-Z2-7]{4}$");
  });

  it("SyncTableNameSchema is snake_case @@map output", () => {
    expect(SyncTableNameSchema.parse("fee_payments")).toBe("fee_payments");
    expect(SyncTableNameSchema.safeParse("FeePayments").success).toBe(false);
    expect(SyncTableNameSchema.safeParse("_private").success).toBe(false);
  });

  it("IsoInstantSchema accepts Z and offset instants", () => {
    expect(IsoInstantSchema.safeParse("2026-07-26T09:10:00.000Z").success).toBe(true);
    expect(IsoInstantSchema.safeParse("2026-07-26T14:10:00+05:00").success).toBe(true);
    expect(IsoInstantSchema.safeParse("2026-07-26").success).toBe(false);
  });
});

describe("provisional numbers (sync-decision §6)", () => {
  it("formats PRV-{deviceCode}-{zeroPad(seq,6)}", () => {
    const code = DeviceCodeSchema.parse("K7QX");
    expect(formatProvisionalNo(code, 123)).toBe("PRV-K7QX-000123");
    expect(formatProvisionalNo(code, 123)).toMatch(PROVISIONAL_NO_PATTERN);
    expect(formatProvisionalNo(code, 1_000_000)).toBe("PRV-K7QX-1000000"); // widens
    expect(() => formatProvisionalNo(code, 0)).toThrow(RangeError);
    expect(() => formatProvisionalNo(code, 1.5)).toThrow(RangeError);
  });
});

describe("mutation types", () => {
  it("accepts '<module>.<verb>' and brands via mutationType()", () => {
    expect(mutationType("master.update")).toBe("master.update");
    expect(MutationTypeSchema.safeParse("fees.recordPayment").success).toBe(true);
    expect(MutationTypeSchema.safeParse("attendance.markSheet").success).toBe(true);
    expect(MutationTypeSchema.safeParse("students.admit").success).toBe(true);
  });

  it("rejects non-catalog shapes", () => {
    for (const bad of [
      "masterupdate", // no dot
      "Master.update", // uppercase module
      "master.Update", // uppercase verb head
      "master.update.extra", // two dots
      "master.", // empty verb
      ".update", // empty module
      "master_data.update", // underscore module
    ]) {
      expect(MutationTypeSchema.safeParse(bad).success).toBe(false);
    }
    expect(() => mutationType("bad.")).toThrow();
  });

  it("Stage-C registry holds the generic category-M pair, all pattern-valid", () => {
    expect(MUTATION_TYPES).toEqual({
      masterCreate: "master.create",
      masterUpdate: "master.update",
    });
    for (const type of Object.values(MUTATION_TYPES)) {
      expect(type).toMatch(MUTATION_TYPE_PATTERN);
      expect(MutationTypeSchema.safeParse(type).success).toBe(true);
    }
  });
});

describe("OutboxMutation", () => {
  const mutation: OutboxMutation = {
    mutationId: 4102,
    type: mutationType("fees.recordPayment"),
    opSchema: 2,
    hlc: HlcStringSchema.parse(HLC),
    args: {
      paymentId: UUID_V7,
      studentId: newId(),
      invoiceId: newId(),
      amountPaisa: "350000", // string paisa (paisaToJSON)
      method: "cash",
      provisionalReceiptNo: "PRV-K7QX-000123",
      collectedAt: "2026-07-26T09:10:00.000Z",
    },
    entityIds: [UUID_V7, UUID_V4], // any-version UUID references
    enqueuedAt: "2026-07-26T09:10:01.000Z",
  };

  it("round-trips the spec §5 payment fixture", () => {
    expect(OutboxMutationSchema.parse(mutation)).toEqual(mutation);
  });

  it("requires args, at least one entityId, and a positive mutationId", () => {
    expect(
      OutboxMutationSchema.safeParse({ ...mutation, args: undefined }).success,
    ).toBe(false);
    expect(
      OutboxMutationSchema.safeParse({ ...mutation, entityIds: [] }).success,
    ).toBe(false);
    expect(
      OutboxMutationSchema.safeParse({ ...mutation, mutationId: 0 }).success,
    ).toBe(false);
    expect(
      OutboxMutationSchema.safeParse({ ...mutation, mutationId: 1.5 }).success,
    ).toBe(false);
  });

  const makePush = (ids: number[]): PushRequest =>
    PushRequestSchema.parse({
      deviceId: DEVICE_ID,
      schemaVersion: 7,
      clientBuild: "2026.07.20-3",
      mutations: ids.map((mutationId) => ({ ...mutation, mutationId })),
    });

  it("PushRequest enforces FIFO: strictly ascending mutationIds", () => {
    const request = makePush([4101, 4102, 4108]); // gaps within a batch are legal
    expect(request.mutations).toHaveLength(3);
    expect(() => makePush([4102, 4101])).toThrow(); // out of order
    expect(() => makePush([4101, 4101])).toThrow(); // duplicate
    expect(() => makePush([])).toThrow(); // empty batch
  });

  it("PushRequest caps batches at PUSH_BATCH_MAX_MUTATIONS", () => {
    const ids = Array.from({ length: PUSH_BATCH_MAX_MUTATIONS }, (_, i) => i + 1);
    expect(makePush(ids).mutations).toHaveLength(200);
    expect(() => makePush([...ids, 201])).toThrow();
  });
});

describe("PushResponse", () => {
  const response: PushResponse = {
    lastMutationId: 4102,
    minSchemaVersion: 6,
    minClientBuild: "2026.07.01-1",
    results: [
      {
        mutationId: 4101,
        status: "applied",
        effects: { receiptNo: "RCP-2026-000891", rowVersions: ["184301"] },
        conflicts: [
          {
            table: "students",
            entityId: UUID_V7,
            field: "phone",
            losingHlc: HlcStringSchema.parse("1753500000000-0000-M2ZP"),
            winningHlc: HlcStringSchema.parse(HLC),
          },
        ],
      },
      // retried payment: stored result verbatim, SAME receipt number
      {
        mutationId: 4102,
        status: "skipped",
        effects: { receiptNo: "RCP-2026-000891" },
      },
      { mutationId: 4103, status: "held", reason: HELD_REASONS.FEE_POSSIBLE_DUPLICATE },
      {
        mutationId: 4104,
        status: "rejected",
        error: { code: "PERM_FORBIDDEN", message: "Not allowed." },
      },
    ],
    control: { killSwitch: "none" },
  };

  it("round-trips all four result statuses", () => {
    expect(PushResponseSchema.parse(response)).toEqual(response);
  });

  it("held requires reason; rejected requires error; unknown status fails", () => {
    expect(
      PushResultSchema.safeParse({ mutationId: 1, status: "held" }).success,
    ).toBe(false);
    expect(
      PushResultSchema.safeParse({ mutationId: 1, status: "rejected" }).success,
    ).toBe(false);
    expect(
      PushResultSchema.safeParse({ mutationId: 1, status: "duplicate" }).success,
    ).toBe(false); // spec vocabulary is 'skipped'
    expect(
      PushResultSchema.safeParse({ mutationId: 1, status: "superseded" }).success,
    ).toBe(false); // superseded = rejected + SYNC_SUPERSEDED error code
    expect(PUSH_RESULT_STATUSES).toEqual(["applied", "skipped", "held", "rejected"]);
  });

  it("requires the control block and version-gate echo", () => {
    const { control: _control, ...withoutControl } = response;
    expect(PushResponseSchema.safeParse(withoutControl).success).toBe(false);
    const { minSchemaVersion: _min, ...withoutGate } = response;
    expect(PushResponseSchema.safeParse(withoutGate).success).toBe(false);
  });

  it("rejects malformed error codes on rejected results", () => {
    expect(
      PushResultSchema.safeParse({
        mutationId: 1,
        status: "rejected",
        error: { code: "not-a-code", message: "x" },
      }).success,
    ).toBe(false);
  });
});

describe("Pull", () => {
  it("PullRequest round-trips; cursor must be a string", () => {
    const request = {
      deviceId: DEVICE_ID,
      schemaVersion: 7,
      clientBuild: "2026.07.20-3",
      cursor: "184223",
      scopeVersion: 12,
      epoch: 3,
    };
    expect(PullRequestSchema.parse(request)).toEqual(request);
    expect(
      PullRequestSchema.safeParse({ ...request, cursor: 184223 }).success,
    ).toBe(false);
    expect(
      PullRequestSchema.safeParse({ ...request, limit: 500 }).success,
    ).toBe(true);
    expect(
      PullRequestSchema.safeParse({ ...request, limit: PULL_PAGE_LIMIT + 1 })
        .success,
    ).toBe(false);
  });

  const studentRow = {
    id: UUID_V7,
    institute_id: UUID_V4,
    admission_no: "ADM-2026-0042", // extra snake_case columns pass through
    full_name: "Ayesha Khan",
    monthly_fee_paisa: "350000",
    date_of_birth: "2012-03-14",
    version: 6,
    row_version: "184301",
    hlc: HLC,
    field_hlc: { phone: HLC },
    deleted_at: null,
  };

  const tombstone = {
    id: UUID_V4,
    institute_id: UUID_V4,
    version: 2,
    row_version: "184302",
    hlc: HLC,
    deleted_at: "2026-07-25T10:00:00.000Z",
  };

  // Attendance tables have no deleted_at column at all (corrected in place).
  const attendanceRow = {
    id: newId(),
    institute_id: UUID_V4,
    sheet_id: UUID_V7,
    status: "absent",
    version: 1,
    row_version: "184303",
    hlc: HLC,
  };

  it("SyncRow keeps full row images incl. unknown columns; tombstone = deleted_at set", () => {
    expect(SyncRowSchema.parse(studentRow)).toEqual(studentRow);
    expect(SyncRowSchema.parse(tombstone)).toEqual(tombstone);
    expect(SyncRowSchema.parse(attendanceRow)).toEqual(attendanceRow);
  });

  it("SyncRow enforces the universal sync metadata columns", () => {
    expect(SyncRowSchema.safeParse({ ...studentRow, hlc: undefined }).success).toBe(false);
    expect(
      SyncRowSchema.safeParse({ ...studentRow, row_version: 184301 }).success,
    ).toBe(false); // bigint must be a string on the wire
    expect(SyncRowSchema.safeParse({ ...studentRow, version: 0 }).success).toBe(false);
    const { institute_id: _iid, ...withoutInstitute } = studentRow;
    expect(SyncRowSchema.safeParse(withoutInstitute).success).toBe(false);
  });

  it("PullResponse round-trips changes keyed by table name", () => {
    const response: PullResponse = PullResponseSchema.parse({
      cursor: "184307",
      hasMore: false,
      scopeVersion: 12,
      epoch: 3,
      resetBuckets: [],
      lastMutationId: 4102,
      changes: {
        students: [studentRow],
        attendance_entries: [attendanceRow],
        fee_payments: [],
      },
      serverTime: "2026-07-26T09:15:00.000Z",
      control: { killSwitch: "none" },
    });
    expect(response.changes["students"]).toHaveLength(1);
    expect(response.resetBuckets).toEqual([]);
  });

  it("resetBuckets carries table names to drop + re-bootstrap", () => {
    const parsed = PullResponseSchema.parse({
      cursor: "184307",
      hasMore: true,
      scopeVersion: 13,
      epoch: 3,
      resetBuckets: ["students", "guardians"],
      lastMutationId: 0,
      changes: {},
      serverTime: "2026-07-26T09:15:00.000Z",
      control: { killSwitch: "freeze-writes", message: "Maintenance" },
    });
    expect(parsed.resetBuckets).toEqual(["students", "guardians"]);
    expect(parsed.control.killSwitch).toBe("freeze-writes");
  });
});

describe("Bootstrap", () => {
  it("round-trips the paged per-table snapshot exchange", () => {
    const request = {
      deviceId: DEVICE_ID,
      schemaVersion: 7,
      clientBuild: "2026.07.20-3",
      table: "students",
      page: 0,
    };
    expect(BootstrapRequestSchema.parse(request)).toEqual(request);
    expect(
      BootstrapRequestSchema.safeParse({ ...request, page: -1 }).success,
    ).toBe(false);

    const response = {
      table: "students",
      page: 0,
      rows: [
        {
          id: UUID_V7,
          institute_id: UUID_V4,
          version: 1,
          row_version: "42",
          hlc: HLC,
          deleted_at: null,
        },
      ],
      hasMore: true,
      startCursor: "997", // demo institute counter at snapshot time
      scopeVersion: 12,
      epoch: 3,
      serverTime: "2026-07-26T09:15:00.000Z",
    };
    expect(BootstrapResponseSchema.parse(response)).toEqual(response);
  });
});

describe("RegisterDevice", () => {
  it("round-trips registration", () => {
    const request = {
      platform: "android-installed",
      clientBuild: "2026.07.20-3",
      schemaVersion: 7,
      deviceName: "Reception desk 1",
    };
    expect(RegisterDeviceRequestSchema.parse(request)).toEqual(request);
    const { deviceName: _name, ...minimal } = request;
    expect(RegisterDeviceRequestSchema.parse(minimal)).toEqual(minimal);

    const response = {
      deviceId: UUID_V7,
      deviceCode: "K7QX",
      scopeVersion: 1,
      epoch: 1,
      minSchemaVersion: 1,
    };
    expect(RegisterDeviceResponseSchema.parse(response)).toEqual(response);
    expect(
      RegisterDeviceResponseSchema.safeParse({ ...response, deviceCode: "k7qx" })
        .success,
    ).toBe(false);
    expect(
      RegisterDeviceResponseSchema.safeParse({ ...response, deviceId: UUID_V4 })
        .success,
    ).toBe(false); // server mints v7 ids
  });
});

describe("error codes and gate details", () => {
  it("registers the spec §9 SYNC_* codes", () => {
    expect(SYNC_ERROR_CODES).toEqual({
      SEQUENCE_GAP: "SYNC_SEQUENCE_GAP",
      CLOCK_SKEW: "SYNC_CLOCK_SKEW",
      SUPERSEDED: "SYNC_SUPERSEDED",
      UPGRADE_REQUIRED: "SYNC_UPGRADE_REQUIRED",
      DEVICE_REVOKED: "SYNC_DEVICE_REVOKED",
    });
    for (const code of Object.values(SYNC_ERROR_CODES)) {
      expect(code.startsWith("SYNC_")).toBe(true);
    }
  });

  it("maps transport-level codes to HTTP statuses", () => {
    expect(SYNC_ERROR_HTTP_STATUS).toEqual({
      SYNC_SEQUENCE_GAP: 409,
      SYNC_UPGRADE_REQUIRED: 426,
      SYNC_DEVICE_REVOKED: 401,
    });
  });

  it("SequenceGapDetails carries the resend watermark", () => {
    expect(SequenceGapDetailsSchema.parse({ expected: 4103 })).toEqual({
      expected: 4103,
    });
    expect(SequenceGapDetailsSchema.safeParse({ expected: 0 }).success).toBe(false);
    expect(SequenceGapDetailsSchema.safeParse({}).success).toBe(false);
  });

  it("UpgradeRequiredDetails uses the spec field name minSchemaVersion", () => {
    expect(UpgradeRequiredDetailsSchema.parse({ minSchemaVersion: 7 })).toEqual({
      minSchemaVersion: 7,
    });
    const full = {
      minSchemaVersion: 7,
      minClientBuild: "2026.07.01-1",
      upgradeUrl: "https://ierp.example.com/upgrade",
    };
    expect(UpgradeRequiredDetailsSchema.parse(full)).toEqual(full);
    expect(
      UpgradeRequiredDetailsSchema.safeParse({
        minSchemaVersion: 7,
        upgradeUrl: "not-a-url",
      }).success,
    ).toBe(false);
  });

  it("ControlBlock accepts exactly the four kill-switch levels", () => {
    expect(KILL_SWITCH_LEVELS).toEqual([
      "none",
      "pause-sync",
      "freeze-writes",
      "disable-offline",
    ]);
    for (const killSwitch of KILL_SWITCH_LEVELS) {
      expect(ControlBlockSchema.safeParse({ killSwitch }).success).toBe(true);
    }
    expect(ControlBlockSchema.safeParse({ killSwitch: "purge" }).success).toBe(false);
  });
});

describe("policy constants (spec §5/§6/§7/§8/§9)", () => {
  it("pins the binding numbers", () => {
    expect(PUSH_BATCH_MAX_MUTATIONS).toBe(200);
    expect(PUSH_BATCH_MAX_BYTES).toBe(800 * 1024);
    expect(PULL_PAGE_LIMIT).toBe(1000);
    expect(OFFLINE_GRACE_DAYS).toBe(14);
    expect(DUPLICATE_PAYMENT_WINDOW_DAYS).toBe(7);
    expect(OP_SCHEMA_SUPPORTED_GENERATIONS).toBe(2);
    expect(UPCONVERTER_MIN_RETENTION_DAYS).toBe(30);
    expect(TOMBSTONE_COMPACTION_MIN_DAYS).toBe(90);
    expect(MAX_CLOCK_SKEW_MS).toBe(24 * 60 * 60 * 1000);
    expect(MAX_RETRY_BACKOFF_MS).toBe(24 * 60 * 60 * 1000);
  });
});
