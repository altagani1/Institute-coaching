import { toCivilDate, type CivilDate } from "@/lib/dates";

/**
 * Hourly timezone gating for daily "local morning" jobs (09 §5.1, ADR-8):
 * Vercel Cron fires in UTC every hour; each tick selects only the institutes
 * whose LOCAL clock is currently inside the job's target hour. Pure module —
 * unit-tested with fake clocks at UTC edges.
 */

export interface LocalClock {
  /** Institute-local civil date. */
  date: CivilDate;
  /** Local hour 0–23 at the instant. */
  hour: number;
  /** Local day of month 1–31. */
  day: number;
  /** Local 'YYYY-MM' — `job_runs.period_key` for monthly jobs. */
  monthKey: string;
}

const hourFormatterCache = new Map<string, Intl.DateTimeFormat>();

function hourFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = hourFormatterCache.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hour: "2-digit",
      hour12: false,
    });
    hourFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** The institute-local wall clock at `now` (invalid zones throw RangeError). */
export function localClock(now: Date, timeZone: string): LocalClock {
  const date = toCivilDate(now, timeZone);
  const hourPart = hourFormatter(timeZone)
    .formatToParts(now)
    .find((part) => part.type === "hour")?.value;
  // 'en-CA' with hour12:false renders midnight as '24' in some ICU builds.
  const hour = Number(hourPart ?? "0") % 24;
  return {
    date,
    hour,
    day: Number(date.slice(8, 10)),
    monthKey: date.slice(0, 7),
  };
}

/** 'YYYY-MM' → first-of-month civil date. */
export function monthKeyToPeriod(monthKey: string): CivilDate {
  return `${monthKey}-01` as CivilDate;
}

/** The 'YYYY-MM' before `monthKey` (the month a day-1 close settles). */
export function previousMonthKey(monthKey: string): string {
  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  return `${String(prevYear).padStart(4, "0")}-${String(prevMonth).padStart(2, "0")}`;
}

/** Days in the month of a civil date (for billing-day clamping). */
export function daysInMonthOf(civil: CivilDate): number {
  const year = Number(civil.slice(0, 4));
  const month = Number(civil.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * `generate-monthly-dues` gate (08 §1.4): local hour 0 (the 00:30 tick) on
 * `billing_day` — clamped to the month's last day so day-31 configs still
 * fire in April. Re-attempts of a failed month ride the `job_runs` gate on
 * LATER days at the same hour (crons have no retries; the next gated tick
 * re-attempts any period lacking a succeeded run — 09 §5.1).
 */
export function duesGateOpen(clock: LocalClock, billingDay: number): boolean {
  const effectiveDay = Math.min(Math.max(billingDay, 1), daysInMonthOf(clock.date));
  return clock.hour === 0 && clock.day >= effectiveDay;
}

/** `apply-late-fees` gate: daily, local hour 1 (the 01:30 tick, after dues). */
export function lateFeesGateOpen(clock: LocalClock): boolean {
  return clock.hour === 1;
}

/**
 * `monthly-close` gate: local hour 2; the period settled is the PRIOR month.
 * Deliberately not day-1-only — a close blocked on day 1 (held payments,
 * unapproved vouchers) must re-attempt daily until it succeeds (08 §2.5
 * skip + alert semantics); `job_runs` keeps succeeded months out.
 */
export function monthlyCloseGateOpen(clock: LocalClock): boolean {
  return clock.hour === 2;
}

/** `birthday-digest` gate: daily, local hour 7 (09 §5.2; 07 §6.3). */
export function birthdayDigestGateOpen(clock: LocalClock): boolean {
  return clock.hour === 7;
}

/** `fee-reminders` gate: daily, local hour 9 (09 §5.2 — the whole ladder). */
export function feeRemindersGateOpen(clock: LocalClock): boolean {
  return clock.hour === 9;
}
