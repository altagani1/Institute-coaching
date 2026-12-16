/**
 * Pure data + mapping for `scripts/setup-scheduler.mjs` (no I/O, no env —
 * unit-tested from `src/test/setup-scheduler.test.ts`).
 *
 * Vercel Hobby rejects sub-daily crons, so this deployment variant drives
 * the UNCHANGED `/api/v1/cron/*` Route Handlers from cron-job.org instead
 * (docs/ops/scheduler.md). The catalog below is the exact former
 * `vercel.json` "crons" block; job semantics stay specified by
 * docs/architecture/09-notifications.md §5.2.
 *
 * cron-job.org does NOT accept cron strings — jobs carry a structured
 * schedule object (`{ timezone, expiresAt, minutes, hours, mdays, months,
 * wdays }`, arrays of allowed values, `[-1]` = "every"). Verified against
 * https://docs.cron-job.org/rest-api.html: create is `PUT /jobs` with a
 * top-level `{ "job": { … } }` wrapper; custom request headers live in
 * `job.extendedData.headers`; `requestMethod: 0` is GET.
 */

/** Title prefix that marks jobs as owned by this script (idempotency key). */
export const TITLE_PREFIX = "institute-erp:";

/**
 * @typedef {object} CronJobSpec
 * @property {string} path      App-relative route, e.g. "/api/v1/cron/…".
 * @property {string} schedule  Five-field cron expression, UTC semantics.
 */

/**
 * The 9-job catalog — verbatim the schedules that used to live in
 * `vercel.json` "crons". Single source for the scheduler script; keep in
 * lockstep with 09-notifications.md §5.2.
 *
 * @type {readonly CronJobSpec[]}
 */
export const CRON_JOBS = Object.freeze([
  { path: "/api/v1/cron/dispatch-outbox", schedule: "* * * * *" },
  { path: "/api/v1/cron/dispatch-announcements", schedule: "*/5 * * * *" },
  { path: "/api/v1/cron/generate-monthly-dues", schedule: "30 * * * *" },
  { path: "/api/v1/cron/apply-late-fees", schedule: "30 * * * *" },
  { path: "/api/v1/cron/fee-reminders", schedule: "0 * * * *" },
  { path: "/api/v1/cron/birthday-digest", schedule: "0 * * * *" },
  { path: "/api/v1/cron/monthly-close", schedule: "0 * * * *" },
  {
    path: "/api/v1/cron/materialize-recurring-expenses",
    schedule: "0 * * * *",
  },
  { path: "/api/v1/cron/ai-monthly-batch", schedule: "0 * * * *" },
]);

/**
 * @typedef {object} CronJobOrgSchedule
 * @property {string} timezone
 * @property {number} expiresAt
 * @property {number[]} minutes
 * @property {number[]} hours
 * @property {number[]} mdays
 * @property {number[]} months
 * @property {number[]} wdays
 */

/**
 * @typedef {object} CronJobOrgJobPayload
 * @property {{ title: string, url: string, enabled: boolean,
 *   saveResponses: boolean, requestMethod: number,
 *   schedule: CronJobOrgSchedule,
 *   extendedData: { headers: Record<string, string> } }} job
 */

/** Field order/bounds of a five-field cron expression. `wdays` admits 7 as
 *  a Sunday alias (normalized to 0, cron-job.org's Sunday). */
const CRON_FIELDS = /** @type {const} */ ([
  { name: "minutes", min: 0, max: 59 },
  { name: "hours", min: 0, max: 23 },
  { name: "mdays", min: 1, max: 31 },
  { name: "months", min: 1, max: 12 },
  { name: "wdays", min: 0, max: 7 },
]);

/**
 * Expand one cron field ("*", "n", "a-b", "* / n" steps, comma lists) into
 * cron-job.org's array form. Bare "*" maps to their `[-1]` ("every")
 * sentinel; anything else expands to the explicit sorted value list.
 *
 * @param {string} field
 * @param {{ name: string, min: number, max: number }} bounds
 * @returns {number[]}
 */
export function cronFieldToArray(field, bounds) {
  if (field === "*") return [-1];
  /** @type {Set<number>} */
  const values = new Set();
  for (const part of field.split(",")) {
    const match = /^(\*|\d+-\d+|\d+)(?:\/(\d+))?$/.exec(part);
    if (match === null) {
      throw new Error(
        `unsupported cron token "${part}" in ${bounds.name} field "${field}"`,
      );
    }
    const base = /** @type {string} */ (match[1]);
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (step < 1) {
      throw new Error(`invalid step in cron token "${part}" (${bounds.name})`);
    }
    let lo;
    let hi;
    if (base === "*") {
      lo = bounds.min;
      hi = bounds.max;
    } else if (base.includes("-")) {
      const [a, b] = base.split("-").map(Number);
      lo = /** @type {number} */ (a);
      hi = /** @type {number} */ (b);
    } else {
      lo = Number(base);
      // "30/10" style: a start with a step runs to the field maximum.
      hi = match[2] === undefined ? lo : bounds.max;
    }
    if (lo < bounds.min || hi > bounds.max || lo > hi) {
      throw new Error(
        `cron token "${part}" out of range ${bounds.min}-${bounds.max} (${bounds.name})`,
      );
    }
    for (let v = lo; v <= hi; v += step) {
      // Cron allows 7 for Sunday; cron-job.org wdays are 0 (Sun) – 6 (Sat).
      values.add(bounds.name === "wdays" && v === 7 ? 0 : v);
    }
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Parse a five-field cron expression into cron-job.org's schedule arrays
 * (without timezone/expiresAt — `buildJobPayload` adds those).
 *
 * @param {string} expression
 * @returns {{ minutes: number[], hours: number[], mdays: number[],
 *   months: number[], wdays: number[] }}
 */
export function parseCronExpression(expression) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `expected a five-field cron expression, got "${expression}"`,
    );
  }
  const [minutes, hours, mdays, months, wdays] = CRON_FIELDS.map((bounds, i) =>
    cronFieldToArray(/** @type {string} */ (fields[i]), bounds),
  );
  return {
    minutes: /** @type {number[]} */ (minutes),
    hours: /** @type {number[]} */ (hours),
    mdays: /** @type {number[]} */ (mdays),
    months: /** @type {number[]} */ (months),
    wdays: /** @type {number[]} */ (wdays),
  };
}

/**
 * The job's stable identity on cron-job.org (idempotent re-runs match on
 * this): "institute-erp:" + the route basename.
 *
 * @param {CronJobSpec} spec
 * @returns {string}
 */
export function jobTitle(spec) {
  const key = spec.path.split("/").at(-1);
  if (key === undefined || key === "") {
    throw new Error(`cannot derive a job key from path "${spec.path}"`);
  }
  return `${TITLE_PREFIX}${key}`;
}

/**
 * Map one catalog entry to the exact `PUT /jobs` request body.
 *
 * Timezone is pinned to "UTC" so schedules keep Vercel Cron's UTC semantics
 * — the hourly jobs gate on institute-local time inside the handler, which
 * only works if the tick cadence itself stays UTC.
 *
 * @param {CronJobSpec} spec
 * @param {{ appUrl: string, cronSecret: string }} options
 * @returns {CronJobOrgJobPayload}
 */
export function buildJobPayload(spec, { appUrl, cronSecret }) {
  if (typeof cronSecret !== "string" || cronSecret === "") {
    throw new Error(
      "CRON_SECRET is required — the jobs authenticate with `Authorization: Bearer <CRON_SECRET>`",
    );
  }
  /** @type {URL} */
  let origin;
  try {
    origin = new URL(appUrl);
  } catch {
    throw new Error(`--app-url is not a valid URL: "${appUrl}"`);
  }
  if (origin.protocol !== "https:" && origin.protocol !== "http:") {
    throw new Error(`--app-url must be http(s), got "${appUrl}"`);
  }
  const base = appUrl.replace(/\/+$/, "");
  return {
    job: {
      title: jobTitle(spec),
      url: `${base}${spec.path}`,
      enabled: true,
      saveResponses: true,
      requestMethod: 0, // GET — cron ticks are GET /api/v1/cron/<job_key>
      schedule: {
        timezone: "UTC",
        expiresAt: 0, // never expires
        ...parseCronExpression(spec.schedule),
      },
      extendedData: {
        headers: { Authorization: `Bearer ${cronSecret}` },
      },
    },
  };
}

/**
 * The full catalog mapped to request bodies (what `--dry-run` prints and
 * the live run sends).
 *
 * @param {{ appUrl: string, cronSecret: string }} options
 * @returns {CronJobOrgJobPayload[]}
 */
export function buildAllJobPayloads(options) {
  return CRON_JOBS.map((spec) => buildJobPayload(spec, options));
}
