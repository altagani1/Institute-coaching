import { type Paisa } from "@/lib/money";

/**
 * Amount-in-words for receipts (08 §1.7): English digits-to-words in the
 * Pakistani numbering system (thousand → lakh → crore), the form auditors
 * and parents expect on printed money documents. Pure and dependency-free so
 * both the print-CSS receipt component and the server PDF template share the
 * exact same words (08 §0.3 one-layout rule).
 */

const ONES = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
] as const;

const TENS = [
  "",
  "",
  "Twenty",
  "Thirty",
  "Forty",
  "Fifty",
  "Sixty",
  "Seventy",
  "Eighty",
  "Ninety",
] as const;

/** 1–99. */
function twoDigitWords(n: number): string {
  if (n < 20) return ONES[n] ?? "";
  const tens = TENS[Math.trunc(n / 10)] ?? "";
  const unit = ONES[n % 10] ?? "";
  return unit === "" ? tens : `${tens}-${unit}`;
}

/** 1–999. */
function threeDigitWords(n: number): string {
  const hundreds = Math.trunc(n / 100);
  const rest = n % 100;
  const parts: string[] = [];
  if (hundreds > 0) parts.push(`${ONES[hundreds]} Hundred`);
  if (rest > 0) parts.push(twoDigitWords(rest));
  return parts.join(" ");
}

const THOUSAND = 1_000n;
const LAKH = 100_000n;
const CRORE = 10_000_000n;

/**
 * Non-negative integer → English words in the Pakistani grouping
 * (`12,34,56,789` → "Twelve Crore Thirty-Four Lakh Fifty-Six Thousand Seven
 * Hundred Eighty-Nine"). Amounts of a crore crore and beyond recurse on the
 * crore group. `0n` → "Zero".
 */
export function integerToWordsEn(value: bigint): string {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError("integerToWordsEn expects a non-negative bigint");
  }
  if (value === 0n) return "Zero";

  const parts: string[] = [];
  let rest = value;

  const crores = rest / CRORE;
  rest %= CRORE;
  if (crores > 0n) parts.push(`${integerToWordsEn(crores)} Crore`);

  const lakhs = Number(rest / LAKH);
  rest %= LAKH;
  if (lakhs > 0) parts.push(`${twoDigitWords(lakhs)} Lakh`);

  const thousands = Number(rest / THOUSAND);
  rest %= THOUSAND;
  if (thousands > 0) parts.push(`${twoDigitWords(thousands)} Thousand`);

  const units = Number(rest);
  if (units > 0) parts.push(threeDigitWords(units));

  return parts.join(" ");
}

/**
 * Paisa → the receipt "amount in words" line:
 * `350000n` → "Three Thousand Five Hundred Rupees Only";
 * `1250n` → "Twelve Rupees and Fifty Paisa Only".
 * Negative input is a caller bug (money documents never word negatives).
 */
export function amountInWordsPKR(paisa: Paisa): string {
  if (typeof paisa !== "bigint" || paisa < 0n) {
    throw new RangeError("amountInWordsPKR expects non-negative bigint paisa");
  }
  const rupees = paisa / 100n;
  const fraction = Number(paisa % 100n);
  const rupeeWords = `${integerToWordsEn(rupees)} Rupees`;
  return fraction === 0
    ? `${rupeeWords} Only`
    : `${rupeeWords} and ${twoDigitWords(fraction)} Paisa Only`;
}
