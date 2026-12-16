import { z } from "zod";

import { paisaFromJSON } from "@/lib/money";
import {
  IsoInstantSchema,
  mutationType,
  PaisaStringSchema,
  PROVISIONAL_NO_PATTERN,
  RowVersionStringSchema,
  UuidSchema,
  UuidV7Schema,
} from "@/lib/sync-protocol";

/**
 * Payments-core contract (08 §1.6–§1.10, sync-decision §6 F-category) — ONE
 * schema, two parses (ADR-9): the client enqueuer
 * (`features/fees/mutations.offline.ts`) and the server rebase handler
 * (`handlers/fees.record-payment.ts`) both parse
 * {@link RecordPaymentArgsSchema}; the ack applier and the money test suites
 * parse {@link RecordPaymentEffectsSchema}. Money is integer paisa carried
 * as decimal strings (ADR-7 transport form).
 */

/* -------------------------------------------------------------------------- *
 * Mutation type
 * -------------------------------------------------------------------------- */

/**
 * `fees.recordPayment` — OB outbox mutation ONLY (03 §10.2: no Server Action
 * exists; payments ride the outbox even when online). Already a member of
 * `DEBOUNCE_BYPASS_MUTATION_TYPES` and `CAPTURE_ONLY_MUTATION_TYPES` — cash
 * wants the shortest at-risk window and never blocks on a lapsed token.
 */
export const FEES_RECORD_PAYMENT = mutationType("fees.recordPayment");
/** Current op-schema generation for `fees.recordPayment` captures. */
export const FEES_RECORD_PAYMENT_OP_SCHEMA = 1;

/* -------------------------------------------------------------------------- *
 * Vocabularies (mirror the Postgres enums — 02/_base.prisma)
 * -------------------------------------------------------------------------- */

export const PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "jazzcash",
  "easypaisa",
  "cheque",
  "card",
  "other",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: "Cash",
  bank_transfer: "Bank transfer",
  jazzcash: "JazzCash",
  easypaisa: "Easypaisa",
  cheque: "Cheque",
  card: "Card",
  other: "Other",
};

export const PAYMENT_STATUSES = ["confirmed", "held", "voided"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** Held-payment resolutions (08 §1.10): confirm numbers NOW; reject never numbers. */
export const HELD_RESOLUTIONS = ["confirm", "reject"] as const;
export type HeldResolution = (typeof HELD_RESOLUTIONS)[number];

/* -------------------------------------------------------------------------- *
 * Wire primitives
 * -------------------------------------------------------------------------- */

/** Positive integer paisa string (`CHK amount > 0` mirrored at the boundary). */
export const PositivePaisaStringSchema = PaisaStringSchema.refine(
  (value) => paisaFromJSON(value) > 0n,
  "Amount must be greater than zero",
);

const noteText = z.string().trim().min(1).max(500);

/* -------------------------------------------------------------------------- *
 * fees.recordPayment — wire args (sync-decision §5 example, ratified names)
 * -------------------------------------------------------------------------- */

export const RecordPaymentArgsSchema = z.object({
  /** Client-minted UUIDv7 — the payment row's PK (ADR-3), idempotency guard. */
  paymentId: UuidV7Schema,
  studentId: UuidSchema,
  /** Integer paisa, string transport (ADR-7). Strictly positive. */
  amountPaisa: PositivePaisaStringSchema,
  method: z.enum(PAYMENT_METHODS),
  /** Capture-time cashier pin — allocation hint, never authoritative (02 §6.5). */
  intendedInvoiceId: UuidSchema.optional(),
  /** Capture instant from the device clock (`collected_at`; forensic order
   * uses `recorded_at`, the server apply clock — sync-decision §9). */
  collectedAt: IsoInstantSchema,
  note: noteText.optional(),
  /** `PRV-{deviceCode}-{seq}` printed on the offline slip; persists forever
   * as the searchable alias next to the official number (sync-decision §6). */
  provisionalNo: z.string().regex(PROVISIONAL_NO_PATTERN),
});
export type RecordPaymentArgs = z.infer<typeof RecordPaymentArgsSchema>;

/** Screen-facing input: the enqueuer mints `paymentId`/`provisionalNo`. */
export const RecordPaymentInputSchema = z.object({
  studentId: UuidSchema,
  amountPaisa: PositivePaisaStringSchema,
  method: z.enum(PAYMENT_METHODS),
  intendedInvoiceId: UuidSchema.optional(),
  /** Defaults to the enqueue instant. */
  collectedAt: IsoInstantSchema.optional(),
  note: noteText.optional(),
});
export type RecordPaymentInput = z.infer<typeof RecordPaymentInputSchema>;

/** Parking keys + per-record sync chips (payment AND student badge). */
export function recordPaymentEntityIds(args: RecordPaymentArgs): string[] {
  return [args.paymentId, args.studentId];
}

/* -------------------------------------------------------------------------- *
 * fees.recordPayment — ack effects (server-assigned, applied to the mirror)
 * -------------------------------------------------------------------------- */

export const PaymentAllocationEffectSchema = z.object({
  /** Server-minted `payment_allocations` row id. */
  id: UuidSchema,
  invoiceId: UuidSchema,
  amountPaisa: PositivePaisaStringSchema,
});
export type PaymentAllocationEffect = z.infer<
  typeof PaymentAllocationEffectSchema
>;

export const InvoiceStatusEffectSchema = z.object({
  status: z.enum(["issued", "partially_paid", "paid", "cancelled"]),
  paidPaisa: PaisaStringSchema,
});
export type InvoiceStatusEffect = z.infer<typeof InvoiceStatusEffectSchema>;

/**
 * `effects` of an `applied`/`skipped` `fees.recordPayment` result. A replay
 * (same `deviceId`+`mutationId`) returns this VERBATIM from the mutation
 * ledger — same `receiptNo`, no second charge (sync-decision §5).
 */
export const RecordPaymentEffectsSchema = z.object({
  /** Official gapless number (`RCP-000891`), allocated at apply. */
  receiptNo: z.string().min(1),
  allocations: z.array(PaymentAllocationEffectSchema),
  /** Post-allocation snapshot of every touched invoice. */
  invoiceStatuses: z.record(UuidSchema, InvoiceStatusEffectSchema),
  /** This payment's unallocated remainder — the advance credit (02 §6.6). */
  creditRemainderPaisa: PaisaStringSchema,
  rowVersions: z.array(RowVersionStringSchema),
  /** Set on the secondary replay path (same `paymentId`, new mutation id). */
  alreadyExisted: z.boolean().optional(),
});
export type RecordPaymentEffects = z.infer<typeof RecordPaymentEffectsSchema>;

/* -------------------------------------------------------------------------- *
 * Online-only Server Action inputs (03 §10.2 — `fees:approve`, admin)
 * -------------------------------------------------------------------------- */

export const VoidPaymentInputSchema = z.object({
  paymentId: UuidSchema,
  reason: noteText,
});
export type VoidPaymentInput = z.infer<typeof VoidPaymentInputSchema>;

export const ResolveHeldPaymentInputSchema = z.object({
  paymentId: UuidSchema,
  resolution: z.enum(HELD_RESOLUTIONS),
  note: noteText.optional(),
});
export type ResolveHeldPaymentInput = z.infer<
  typeof ResolveHeldPaymentInputSchema
>;
