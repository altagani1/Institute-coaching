import { Prisma } from "@prisma/client";

import { AppError } from "@/lib/errors";
import type { SyncRow } from "@/lib/sync-protocol";

/**
 * Row-image serializer for pull/bootstrap (sync protocol serialization
 * rules): Prisma result objects → snake_case wire rows the client upserts
 * into Dexie VERBATIM.
 *
 * - Field names map camelCase → the Postgres column (`@@map` output) via the
 *   runtime DMMF — never a hand list, so new columns are covered on
 *   generation.
 * - `BigInt` (row_version, *_paisa) → decimal strings (2^53 rule).
 * - `DateTime` → ISO instants, EXCEPT the `@db.Date` civil columns (ADR-8)
 *   which serialize as `'YYYY-MM-DD'`. The runtime DMMF does not expose
 *   native types, so civil columns are the explicit {@link CIVIL_DATE_FIELDS}
 *   map below — `serialize.test.ts` asserts every entry exists so the map
 *   cannot drift silently; new `@db.Date` columns MUST be added here.
 * - Relations are never fetched (scalar-only `findMany`) and Json passes
 *   through (`field_hlc`).
 */

/** `Model.fieldName` pairs of every `@db.Date` column on a synced model. */
export const CIVIL_DATE_FIELDS: ReadonlySet<string> = new Set([
  "AcademicSession.startDate",
  "AcademicSession.endDate",
  "AttendanceSheet.attendanceDate",
  "Enrollment.enrolledOn",
  "Enrollment.endedOn",
  "ExpenseVoucher.expenseDate",
  "FeeInvoice.period",
  "FeeInvoice.dueDate",
  "FeeStructure.effectiveFrom",
  "FinancePeriod.period",
  "SalaryPayslip.period",
  "Student.dateOfBirth",
  "Student.admissionDate",
  "StudentDiscount.effectiveFrom",
  "StudentDiscount.effectiveTo",
  "Teacher.joiningDate",
  "TeacherSalaryRevision.effectiveFrom",
  "Test.testDate",
  "TestSession.startDate",
  "TestSession.endDate",
]);

interface FieldPlanEntry {
  /** Prisma field name. */
  name: string;
  /** Wire (Postgres) column name. */
  column: string;
  kind: "bigint" | "instant" | "civil" | "passthrough";
}

const planCache = new Map<string, FieldPlanEntry[]>();

function fieldPlan(model: string): FieldPlanEntry[] {
  const cached = planCache.get(model);
  if (cached !== undefined) return cached;

  const dmmfModel = Prisma.dmmf.datamodel.models.find((m) => m.name === model);
  if (dmmfModel === undefined) {
    throw new AppError(
      "INT_SYNC_MODEL_MISSING",
      `Model '${model}' not found in the Prisma datamodel.`,
      500,
    );
  }

  const plan: FieldPlanEntry[] = [];
  for (const field of dmmfModel.fields) {
    if (field.kind !== "scalar" && field.kind !== "enum") continue;
    const column = field.dbName ?? field.name;
    const kind: FieldPlanEntry["kind"] =
      field.type === "BigInt"
        ? "bigint"
        : field.type === "DateTime"
          ? CIVIL_DATE_FIELDS.has(`${model}.${field.name}`)
            ? "civil"
            : "instant"
          : "passthrough";
    plan.push({ name: field.name, column, kind });
  }
  planCache.set(model, plan);
  return plan;
}

function serializeValue(value: unknown, kind: FieldPlanEntry["kind"]): unknown {
  if (value === null || value === undefined) return value ?? null;
  switch (kind) {
    case "bigint":
      return (value as bigint).toString();
    case "civil":
      return (value as Date).toISOString().slice(0, 10);
    case "instant":
      return (value as Date).toISOString();
    case "passthrough":
      return value;
  }
}

/** One Prisma result object → a protocol `SyncRow` (snake_case, stringly). */
export function serializeSyncRow(
  model: string,
  row: Record<string, unknown>,
): SyncRow {
  const wire: Record<string, unknown> = {};
  for (const field of fieldPlan(model)) {
    if (!(field.name in row)) continue;
    wire[field.column] = serializeValue(row[field.name], field.kind);
  }
  return wire as SyncRow;
}
