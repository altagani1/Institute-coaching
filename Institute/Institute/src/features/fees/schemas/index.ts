/**
 * Fees module contract barrel — the ONE import path other layers use
 * (`@/features/fees/schemas`). Two halves, two owners:
 *
 * - `payments.ts` — payments core (fees.recordPayment wire args/effects,
 *   void/held-resolution inputs, payment vocabularies).
 * - `billing.ts` — billing half (fee structures, invoices, discounts, dues).
 * - `receipt.ts` — the shared receipt data model (print-CSS + PDF templates
 *   render the same shape, 08 §0.3).
 */

export * from "./payments";
export * from "./billing";
export * from "./receipt";
