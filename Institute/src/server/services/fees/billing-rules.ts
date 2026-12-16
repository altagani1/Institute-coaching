import type {
  FeeItemType,
  ProrationMode,
} from "@/features/fees/schemas/billing";
import { compareCivil, type CivilDate } from "@/lib/dates";
import { percentOf, type Paisa } from "@/lib/money";

/**
 * PURE billing rules — the binding order of operations of 08 §1.3/§1.4 and
 * the late-fee accrual math of 08 §1.9, with zero I/O so every rule is
 * unit-testable without a database. The DB-facing services
 * (`billing-structures.ts`, `billing.ts`, `billing-late-fees.ts`) load rows
 * and delegate every computation here.
 *
 * ## Order of operations for a monthly invoice (BINDING, 08 §1.3)
 *
 *   1. STRUCTURE — first match wins: (a) explicit `student_fee_assignments`
 *      pin; (b) `fee_structures` for (class, batch) effective at P;
 *      (c) (class, batch NULL); (d) institute-wide default (class NULL).
 *      "Effective at P" = the row with the greatest `effective_from` <= P in
 *      that scope. No match -> nothing billed.
 *   2. BASE LINES — every `recurrence='monthly'` item becomes a `charge`
 *      line; mid-month admissions prorate each line per the institute
 *      `proration` setting (08 §1.4) at this step, so every later derivation
 *      sees the prorated base. Derived amounts are STORED (ADR-7).
 *   3. PERCENTAGE DISCOUNTS — each active discount covering P computes
 *      `round_half_up(base x percent_bp / 10000)` on ITS step-2 base (the
 *      charge lines its `applies_to` covers) — never compounding.
 *   4. FIXED DISCOUNTS — subtracted after percentages.
 *   5. Discounts fold in deterministic order (percent before fixed, then
 *      `effective_from`, then id), each line capped at the remaining
 *      discountable base so SUM(discount lines) <= gross and net floors at 0.
 */

/* -------------------------------------------------------------------------- *
 * 1. Structure resolution (08 §1.3 step 1)
 * -------------------------------------------------------------------------- */

export interface StructureCandidate {
  id: string;
  classId: string | null;
  batchId: string | null;
  /** Civil date — new pricing = new row (08 §1.2). */
  effectiveFrom: CivilDate;
}

export interface EnrollmentGroup {
  classId: string;
  batchId: string;
}

/** Latest `effective_from` <= period within one scope rung; null if none. */
function latestEffective(
  candidates: StructureCandidate[],
  period: CivilDate,
): StructureCandidate | null {
  let best: StructureCandidate | null = null;
  for (const candidate of candidates) {
    if (compareCivil(candidate.effectiveFrom, period) > 0) continue;
    if (best === null || compareCivil(candidate.effectiveFrom, best.effectiveFrom) > 0) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Pick the structure that bills enrollment E for period P (08 §1.3 step 1).
 * `assignedStructureId` — the live `student_fee_assignments` pin — wins
 * outright when present. Returns the structure id, or null (nothing billed).
 */
export function pickStructure(
  candidates: StructureCandidate[],
  enrollment: EnrollmentGroup,
  period: CivilDate,
  assignedStructureId?: string | null,
): string | null {
  if (assignedStructureId != null) return assignedStructureId;

  const rungs: ((c: StructureCandidate) => boolean)[] = [
    (c) => c.classId === enrollment.classId && c.batchId === enrollment.batchId,
    (c) => c.classId === enrollment.classId && c.batchId === null,
    (c) => c.classId === null && c.batchId === null,
  ];
  for (const matches of rungs) {
    const winner = latestEffective(candidates.filter(matches), period);
    if (winner !== null) return winner.id;
  }
  return null;
}

/* -------------------------------------------------------------------------- *
 * 2. Proration (08 §1.4)
 * -------------------------------------------------------------------------- */

function civilParts(civil: CivilDate): { year: number; month: number; day: number } {
  return {
    year: Number(civil.slice(0, 4)),
    month: Number(civil.slice(5, 7)),
    day: Number(civil.slice(8, 10)),
  };
}

export function daysInCivilMonth(civil: CivilDate): number {
  const { year, month } = civilParts(civil);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Same calendar month? (period keys are first-of-month civil dates.) */
export function sameCivilMonth(a: CivilDate, b: CivilDate): boolean {
  return a.slice(0, 7) === b.slice(0, 7);
}

/**
 * Prorate one monthly charge for an enrollment that began mid-month within
 * the billing period (08 §1.4). Enrollments that predate the period (or
 * start on day 1) always bill in full.
 *
 * - `none`  (default): whole months — the first billed month is billed in
 *   full regardless of the admission day (the market norm per 08 §1.4).
 * - `half`  : admissions after the 15th pay half the month, else full.
 * - `daily` : `amount x remaining_days / days_in_month`, half-up (ADR-7),
 *   where `remaining_days` includes the admission day itself.
 */
export function prorateMonthlyCharge(
  amountPaisa: Paisa,
  period: CivilDate,
  enrolledOn: CivilDate,
  mode: ProrationMode,
): Paisa {
  if (!sameCivilMonth(period, enrolledOn)) return amountPaisa;
  const day = civilParts(enrolledOn).day;
  if (day <= 1 || mode === "none") return amountPaisa;

  if (mode === "half") {
    return day > 15 ? percentOf(amountPaisa, 5_000) : amountPaisa;
  }
  // daily
  const total = daysInCivilMonth(period);
  const remaining = total - day + 1;
  // Integer proration with half-up rounding: amount * remaining / total.
  const numerator = amountPaisa * BigInt(remaining) * 2n + BigInt(total);
  return numerator / (BigInt(total) * 2n);
}

/* -------------------------------------------------------------------------- *
 * 3–5. Invoice line composition (08 §1.3 steps 2–5)
 * -------------------------------------------------------------------------- */

export interface MonthlyItemSpec {
  structureItemId: string;
  itemType: FeeItemType;
  label: string;
  amountPaisa: Paisa;
}

export interface DiscountSpec {
  id: string;
  kind: "percent" | "fixed";
  /** Present iff kind='percent' (CHK chk_student_discounts_value). */
  percentBp: number | null;
  /** Present iff kind='fixed'. */
  amountPaisa: Paisa | null;
  /** NULL = all item types. */
  appliesTo: FeeItemType | null;
  reason: string;
  effectiveFrom: CivilDate;
  effectiveTo: CivilDate | null;
}

export interface ComposedChargeLine {
  structureItemId: string;
  itemType: FeeItemType;
  label: string;
  amountPaisa: Paisa;
}

export interface ComposedDiscountLine {
  discountId: string;
  label: string;
  amountPaisa: Paisa;
}

export interface ComposedInvoice {
  charges: ComposedChargeLine[];
  discounts: ComposedDiscountLine[];
  grossPaisa: Paisa;
  discountPaisa: Paisa;
  /** = gross - discount (fines arrive later via the late-fee job). */
  netPaisa: Paisa;
}

/** Is the discount active for period P (a first-of-month civil date)? */
export function discountCoversPeriod(
  discount: Pick<DiscountSpec, "effectiveFrom" | "effectiveTo">,
  period: CivilDate,
): boolean {
  if (compareCivil(discount.effectiveFrom, period) > 0) return false;
  return discount.effectiveTo === null || compareCivil(discount.effectiveTo, period) >= 0;
}

function discountLabel(discount: DiscountSpec): string {
  const reason = discount.reason.replace(/_/g, " ");
  const pretty = reason.charAt(0).toUpperCase() + reason.slice(1);
  return discount.kind === "percent"
    ? `${pretty} (${(discount.percentBp ?? 0) / 100}%)`
    : pretty;
}

/** Deterministic fold order: percent before fixed, then effective_from, then id. */
export function orderDiscounts(discounts: DiscountSpec[]): DiscountSpec[] {
  return [...discounts].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "percent" ? -1 : 1;
    const byDate = compareCivil(a.effectiveFrom, b.effectiveFrom);
    if (byDate !== 0) return byDate;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Compose the monthly invoice for one student (08 §1.3 steps 2–5).
 * `discounts` must already be filtered to rows covering P (use
 * {@link discountCoversPeriod}); ordering happens here. Returns null when the
 * resolved item set is empty (nothing billed — job skips the student).
 */
export function composeMonthlyInvoice(input: {
  items: MonthlyItemSpec[];
  discounts: DiscountSpec[];
  period: CivilDate;
  enrolledOn: CivilDate;
  proration: ProrationMode;
}): ComposedInvoice | null {
  if (input.items.length === 0) return null;

  // Step 2 — prorated charge lines. Zero-amount lines are kept: the invoice
  // stays self-explaining ("Tuition Rs 0 — full scholarship structure").
  const charges: ComposedChargeLine[] = input.items.map((item) => ({
    structureItemId: item.structureItemId,
    itemType: item.itemType,
    label: item.label,
    amountPaisa: prorateMonthlyCharge(
      item.amountPaisa,
      input.period,
      input.enrolledOn,
      input.proration,
    ),
  }));

  const grossPaisa = charges.reduce((sum, line) => sum + line.amountPaisa, 0n);

  // Steps 3–5 — every discount computes on the STEP-2 BASE it covers (never
  // on a running remainder: percentages must not compound). The fold then
  // caps each line at what is still discountable so net floors at 0.
  const baseFor = (appliesTo: FeeItemType | null): Paisa =>
    charges
      .filter((line) => appliesTo === null || line.itemType === appliesTo)
      .reduce((sum, line) => sum + line.amountPaisa, 0n);

  const discounts: ComposedDiscountLine[] = [];
  let discountPaisa = 0n;
  for (const discount of orderDiscounts(input.discounts)) {
    const base = baseFor(discount.appliesTo);
    const raw =
      discount.kind === "percent"
        ? percentOf(base, discount.percentBp ?? 0)
        : (discount.amountPaisa ?? 0n);
    const remaining = grossPaisa - discountPaisa;
    const amount = raw < remaining ? raw : remaining;
    if (amount <= 0n) continue;
    discounts.push({
      discountId: discount.id,
      label: discountLabel(discount),
      amountPaisa: amount,
    });
    discountPaisa += amount;
  }

  return {
    charges,
    discounts,
    grossPaisa,
    discountPaisa,
    netPaisa: grossPaisa - discountPaisa,
  };
}

/* -------------------------------------------------------------------------- *
 * Late-fee accrual (08 §1.9)
 * -------------------------------------------------------------------------- */

export interface LateFeeRuleSpec {
  kind: "fixed" | "per_day" | "percent";
  graceDays: number;
  amountPaisa: Paisa | null;
  percentBp: number | null;
  capPaisa: Paisa | null;
}

/** Whole days from civil date `a` to `b` (positive when b is later). */
export function civilDaysBetween(a: CivilDate, b: CivilDate): number {
  const pa = civilParts(a);
  const pb = civilParts(b);
  const utcA = Date.UTC(pa.year, pa.month - 1, pa.day);
  const utcB = Date.UTC(pb.year, pb.month - 1, pb.day);
  return Math.round((utcB - utcA) / 86_400_000);
}

/**
 * The additional fine to apply TODAY for (invoice, rule) — 08 §1.9:
 *
 * - `fixed`   : one line ever (`min(amount, cap)`), only if none applied yet.
 * - `percent` : once, `round_half_up(balance x bp/10000)`, cap-bounded.
 * - `per_day` : accrual-difference — target = `min(days_overdue x amount,
 *   cap)`; today's line = `target - already_applied`. One line per job-day;
 *   a missed day's accrual is caught up by the next run (totals stay exact,
 *   which is what the cap and the ledger care about).
 *
 * Returns 0n when not yet past `due_date + grace_days` or nothing to add.
 */
export function lateFeeAccrual(input: {
  rule: LateFeeRuleSpec;
  dueDate: CivilDate;
  today: CivilDate;
  /** Current invoice balance (net - paid) at application time. */
  balancePaisa: Paisa;
  /** Total of fine lines this rule already put on this invoice. */
  alreadyAppliedPaisa: Paisa;
  /** Does any application (any day) exist for (invoice, rule)? */
  hasAnyApplication: boolean;
}): Paisa {
  const { rule } = input;
  const daysOverdue =
    civilDaysBetween(input.dueDate, input.today) - rule.graceDays;
  if (daysOverdue <= 0 || input.balancePaisa <= 0n) return 0n;

  const cap = (value: Paisa): Paisa =>
    rule.capPaisa !== null && value > rule.capPaisa ? rule.capPaisa : value;

  switch (rule.kind) {
    case "fixed": {
      if (input.hasAnyApplication) return 0n;
      return cap(rule.amountPaisa ?? 0n);
    }
    case "percent": {
      if (input.hasAnyApplication) return 0n;
      return cap(percentOf(input.balancePaisa, rule.percentBp ?? 0));
    }
    case "per_day": {
      const target = cap((rule.amountPaisa ?? 0n) * BigInt(daysOverdue));
      const delta = target - input.alreadyAppliedPaisa;
      return delta > 0n ? delta : 0n;
    }
  }
}

/* -------------------------------------------------------------------------- *
 * Invoice status derivation (02 §6.4)
 * -------------------------------------------------------------------------- */

export type DerivedInvoiceStatus = "issued" | "partially_paid" | "paid";

/** Denormalized status from (net, paid) — recomputed in every mutating tx. */
export function deriveInvoiceStatus(
  netPaisa: Paisa,
  paidPaisa: Paisa,
): DerivedInvoiceStatus {
  if (paidPaisa >= netPaisa) return "paid";
  return paidPaisa > 0n ? "partially_paid" : "issued";
}
