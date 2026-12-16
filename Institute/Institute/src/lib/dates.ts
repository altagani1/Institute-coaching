/**
 * Civil-date utilities (ADR-8).
 *
 * Calendar-day facts (`attendance_date`, `due_date`, `date_of_birth`, …) are
 * civil dates — plain `'YYYY-MM-DD'` strings, never Date-at-midnight
 * timestamps. "Attendance for 2026-07-26" must not shift when viewed from UTC
 * infra. Instants stay `timestamptz`; converting an instant to a calendar day
 * always goes through an explicit IANA timezone (the institute's).
 */

declare const civilDateBrand: unique symbol;

/** A validated `'YYYY-MM-DD'` calendar date. */
export type CivilDate = string & { readonly [civilDateBrand]: true };

const CIVIL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function daysInMonth(year: number, month: number): number {
  // Day 0 of the next month = last day of `month`. Date.UTC is used purely
  // for calendar arithmetic; no timezone semantics leak in.
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Strict validity check: shape AND real calendar day (leap years included). */
export function isValidCivilDate(value: string): value is CivilDate {
  const match = CIVIL_DATE_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

/** Assert-and-brand a string as a CivilDate. Throws on invalid input. */
export function asCivilDate(value: string): CivilDate {
  if (!isValidCivilDate(value)) {
    throw new RangeError(`Invalid civil date: ${JSON.stringify(value)}`);
  }
  return value;
}

interface CivilParts {
  year: number;
  month: number;
  day: number;
}

function parseCivil(civil: CivilDate): CivilParts {
  // Defensive re-parse: branded types can be forged with a cast.
  const value = asCivilDate(civil);
  return {
    year: Number(value.slice(0, 4)),
    month: Number(value.slice(5, 7)),
    day: Number(value.slice(8, 10)),
  };
}

function toCivilString(year: number, month: number, day: number): CivilDate {
  const y = String(year).padStart(4, "0");
  const m = String(month).padStart(2, "0");
  const d = String(day).padStart(2, "0");
  return `${y}-${m}-${d}` as CivilDate;
}

const zoneFormatterCache = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zoneFormatterCache.get(timeZone);
  if (formatter === undefined) {
    // Throws RangeError for invalid IANA zones — deliberately propagated.
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    zoneFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** The calendar day of an instant, observed in the given IANA timezone. */
export function toCivilDate(date: Date, timeZone: string): CivilDate {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError("Cannot convert an invalid Date to a civil date");
  }
  const parts = zoneFormatter(timeZone).formatToParts(date);
  const lookup = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return toCivilString(
    Number(lookup("year")),
    Number(lookup("month")),
    Number(lookup("day")),
  );
}

/** "Today" in an institute's timezone (e.g. `'Asia/Karachi'`). */
export function todayInZone(timeZone: string): CivilDate {
  return toCivilDate(new Date(), timeZone);
}

/** First and last day of the month containing `civil`. */
export function monthRange(civil: CivilDate): {
  start: CivilDate;
  end: CivilDate;
} {
  const { year, month } = parseCivil(civil);
  return {
    start: toCivilString(year, month, 1),
    end: toCivilString(year, month, daysInMonth(year, month)),
  };
}

/** Pure calendar arithmetic — crosses month/year boundaries correctly. */
export function addDaysCivil(civil: CivilDate, days: number): CivilDate {
  if (!Number.isSafeInteger(days)) {
    throw new TypeError("days must be a safe integer");
  }
  const { year, month, day } = parseCivil(civil);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return toCivilString(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
  );
}

/** Total order on civil dates: negative, zero, or positive (Array#sort-compatible). */
export function compareCivil(a: CivilDate, b: CivilDate): number {
  // ISO 'YYYY-MM-DD' strings order lexicographically = chronologically.
  return a < b ? -1 : a > b ? 1 : 0;
}

export type CivilDateStyle = "short" | "medium" | "long" | "full";

const styleFormatterCache = new Map<CivilDateStyle, Intl.DateTimeFormat>();

function styleFormatter(style: CivilDateStyle): Intl.DateTimeFormat {
  let formatter = styleFormatterCache.get(style);
  if (formatter === undefined) {
    // timeZone: 'UTC' + a UTC-midnight instant renders the civil date itself
    // — the host machine's zone can never shift the displayed day.
    formatter = new Intl.DateTimeFormat("en-PK", {
      dateStyle: style,
      timeZone: "UTC",
    });
    styleFormatterCache.set(style, formatter);
  }
  return formatter;
}

/** Human formatting via Intl, e.g. `formatCivil(d, 'long')` → `"26 July 2026"`. */
export function formatCivil(civil: CivilDate, style: CivilDateStyle): string {
  const { year, month, day } = parseCivil(civil);
  return styleFormatter(style).format(Date.UTC(year, month - 1, day));
}
