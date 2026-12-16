/**
 * Money (ADR-7): all amounts are integer paisa in `bigint`, mirroring
 * Postgres `BIGINT` `*_paisa` columns. Formatting to PKR happens only at the
 * presentation edge (here). JSON cannot carry bigint, so sync payloads use
 * the string transport helpers.
 */

export type Paisa = bigint;

export const PAISA_PER_RUPEE = 100n;

/** Postgres BIGINT bounds — amounts outside this range cannot be stored. */
const PG_BIGINT_MIN = -(2n ** 63n);
const PG_BIGINT_MAX = 2n ** 63n - 1n;

function assertPaisa(value: Paisa, label: string): void {
  // Runtime guard: JS callers routinely mix `number` into money math; that
  // must fail loudly, not coerce.
  if (typeof value !== "bigint") {
    throw new TypeError(`${label} must be a bigint (integer paisa)`);
  }
  if (value < PG_BIGINT_MIN || value > PG_BIGINT_MAX) {
    throw new RangeError(`${label} is outside the storable BIGINT range`);
  }
}

// en-PK: Western 3-digit grouping ("12,345"), per CLDR.
const rupeeFormatter = new Intl.NumberFormat("en-PK", { useGrouping: true });
const compactFormatter = new Intl.NumberFormat("en-PK", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/**
 * Format paisa as PKR: `formatPKR(1234567n)` → `"Rs 12,345.67"`.
 * With `{ compact: true }`: `"Rs 12.3K"` (approximate — display only).
 */
export function formatPKR(
  paisa: Paisa,
  options?: { compact?: boolean },
): string {
  assertPaisa(paisa, "paisa");
  const negative = paisa < 0n;
  const abs = negative ? -paisa : paisa;
  const sign = negative ? "-" : "";

  if (options?.compact === true) {
    // Number conversion is acceptable here: compact notation is inherently
    // approximate and used only for dashboard-style display.
    return `${sign}Rs ${compactFormatter.format(Number(abs) / 100)}`;
  }

  const rupees = abs / PAISA_PER_RUPEE;
  const fraction = abs % PAISA_PER_RUPEE;
  return `${sign}Rs ${rupeeFormatter.format(rupees)}.${fraction
    .toString()
    .padStart(2, "0")}`;
}

// Optional "Rs"/"PKR" prefix; digits with optional well-formed 3-digit
// grouping; at most 2 decimal places. Negative amounts are not valid input.
const CURRENCY_PREFIX_PATTERN = /^(?:Rs\.?|PKR)\s*/i;
const PKR_INPUT_PATTERN = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

/**
 * Parse user-entered PKR amounts into paisa. Accepts `"1,234.56"`, `"1234"`,
 * `"1234.5"`. Returns `null` for anything else (more than 2 decimal places,
 * malformed grouping, negatives, empty input, overflow).
 */
export function parsePKRInput(input: string): Paisa | null {
  const normalized = input.trim().replace(CURRENCY_PREFIX_PATTERN, "");
  if (!PKR_INPUT_PATTERN.test(normalized)) return null;

  const [whole = "0", fraction = ""] = normalized.replace(/,/g, "").split(".");
  const paisa =
    BigInt(whole) * PAISA_PER_RUPEE + BigInt(fraction.padEnd(2, "0"));
  return paisa > PG_BIGINT_MAX ? null : paisa;
}

/**
 * Percentage of an amount, expressed in basis points (1 bp = 0.01%), with
 * half-up rounding (ADR-7: half rounds away from zero). Derived amounts are
 * stored at the point of derivation, never recomputed.
 *
 * `percentOf(10000n, 1250)` → 12.5% of Rs 100 → `1250n` (Rs 12.50).
 */
export function percentOf(paisa: Paisa, bp: number): Paisa {
  assertPaisa(paisa, "paisa");
  if (!Number.isSafeInteger(bp)) {
    throw new TypeError("bp (basis points) must be a safe integer");
  }
  const numerator = paisa * BigInt(bp);
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const rounded = (abs + 5_000n) / 10_000n; // half-up on |x| / 10000
  const result = negative ? -rounded : rounded;
  assertPaisa(result, "percentOf result");
  return result;
}

/** Checked addition: rejects non-bigint operands and BIGINT overflow. */
export function addPaisa(a: Paisa, b: Paisa): Paisa {
  assertPaisa(a, "a");
  assertPaisa(b, "b");
  const sum = a + b;
  assertPaisa(sum, "sum");
  return sum;
}

/** Checked subtraction: rejects non-bigint operands and BIGINT overflow. */
export function subPaisa(a: Paisa, b: Paisa): Paisa {
  assertPaisa(a, "a");
  assertPaisa(b, "b");
  const difference = a - b;
  assertPaisa(difference, "difference");
  return difference;
}

/**
 * DTO edge conversion (06 §8.1): aggregate paisa crosses the RSC→client
 * boundary as `number` (`BigInt` does not survive JSON / React props). Safe
 * only for aggregates — throws once a value exceeds `Number.MAX_SAFE_INTEGER`
 * (~Rs 90 trillion) rather than silently losing precision.
 */
export function paisaToNumber(paisa: Paisa): number {
  assertPaisa(paisa, "paisa");
  const value = Number(paisa);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError("paisa aggregate exceeds Number.MAX_SAFE_INTEGER");
  }
  return value;
}

/** Serialize paisa for JSON transport (sync payloads, IndexedDB mirrors). */
export function paisaToJSON(paisa: Paisa): string {
  assertPaisa(paisa, "paisa");
  return paisa.toString();
}

const PAISA_JSON_PATTERN = /^-?\d+$/;

/** Parse the string transport form back into paisa. Throws on malformed input. */
export function paisaFromJSON(value: string): Paisa {
  if (typeof value !== "string" || !PAISA_JSON_PATTERN.test(value)) {
    throw new TypeError(
      `Invalid paisa JSON value: expected an integer string, got ${JSON.stringify(value)}`,
    );
  }
  const paisa = BigInt(value);
  assertPaisa(paisa, "paisa");
  return paisa;
}
