#!/usr/bin/env node
/**
 * Registers the app's 9 cron ticks on cron-job.org (docs/ops/scheduler.md).
 *
 * Why: this deployment runs on Vercel Hobby, which rejects sub-daily crons
 * — so `vercel.json` no longer declares any, and an external scheduler
 * drives the SAME `/api/v1/cron/*` Route Handlers (unchanged; they verify
 * `Authorization: Bearer CRON_SECRET` regardless of caller).
 *
 * API (verified against https://docs.cron-job.org/rest-api.html):
 *   base   https://api.cron-job.org
 *   auth   Authorization: Bearer <API key>   (Console → Settings → API)
 *   list   GET  /jobs            → { jobs: [{ jobId, title, … }] }
 *   create PUT  /jobs            body { job: { … } } → { jobId }
 *   update PATCH /jobs/<jobId>   body { job: { … } }
 *   limits ~100 requests/day (free), PUT /jobs max 1/s and 5/min,
 *          GET/PATCH max 5/s — creates are throttled below.
 *
 * Usage:
 *   node scripts/setup-scheduler.mjs --app-url https://erp.example.com \
 *     --api-key <cron-job.org key> [--dry-run]
 *
 * Inputs (flag wins over env; `.env` is loaded first when present):
 *   --app-url  | NEXT_PUBLIC_APP_URL   deployed origin the jobs will call
 *   --api-key  | CRONJOB_API_KEY       cron-job.org API key (not for --dry-run)
 *   CRON_SECRET (env / .env)           forwarded as the Authorization header
 *
 * Idempotent: existing jobs titled "institute-erp:<key>" are PATCHed to the
 * catalog state (also converges a rotated CRON_SECRET); others are created.
 * Re-run any time. `--dry-run` prints the exact payloads and exits 0.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CRON_JOBS,
  TITLE_PREFIX,
  buildJobPayload,
  jobTitle,
} from "./setup-scheduler.lib.mjs";

const API_BASE = "https://api.cron-job.org";

// ---- CLI + env --------------------------------------------------------------

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env");
// Guarded: process.loadEnvFile needs Node ≥ 20.12; already-set env wins.
if (typeof process.loadEnvFile === "function" && existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // Unreadable/malformed .env — continue with the ambient environment.
  }
}

/** @type {{ appUrl?: string, apiKey?: string, dryRun: boolean }} */
const args = { dryRun: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const flag = argv[i];
  if (flag === "--dry-run") args.dryRun = true;
  else if (flag === "--app-url") args.appUrl = argv[(i += 1)];
  else if (flag === "--api-key") args.apiKey = argv[(i += 1)];
  else if (flag === "--help" || flag === "-h") {
    console.log(
      "usage: node scripts/setup-scheduler.mjs --app-url <origin> --api-key <key> [--dry-run]\n" +
        "env fallbacks: NEXT_PUBLIC_APP_URL, CRONJOB_API_KEY; CRON_SECRET is always read from env/.env",
    );
    process.exit(0);
  } else fail(`unknown argument "${flag}" (see --help)`);
}

const appUrl = args.appUrl ?? process.env.NEXT_PUBLIC_APP_URL;
const apiKey = args.apiKey ?? process.env.CRONJOB_API_KEY;
const cronSecret = process.env.CRON_SECRET;

if (appUrl === undefined || appUrl === "") {
  fail("missing app URL — pass --app-url or set NEXT_PUBLIC_APP_URL");
}
if (cronSecret === undefined || cronSecret === "") {
  fail(
    "missing CRON_SECRET (env or .env) — jobs must send `Authorization: Bearer <CRON_SECRET>`",
  );
}
if (!args.dryRun && (apiKey === undefined || apiKey === "")) {
  fail(
    "missing API key — pass --api-key or set CRONJOB_API_KEY (cron-job.org Console → Settings → API)",
  );
}

/** @param {string} message @returns {never} */
function fail(message) {
  console.error(`setup-scheduler: ${message}`);
  process.exit(1);
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Dry run ----------------------------------------------------------------

const payloads = CRON_JOBS.map((spec) => ({
  spec,
  payload: buildJobPayload(spec, { appUrl, cronSecret }),
}));

if (args.dryRun) {
  console.log(
    `setup-scheduler: DRY RUN — ${payloads.length} job payloads for PUT ${API_BASE}/jobs (nothing sent)\n`,
  );
  for (const { spec, payload } of payloads) {
    console.log(`# ${payload.job.title}  (cron "${spec.schedule}", UTC)`);
    console.log(JSON.stringify(payload, null, 2));
    console.log("");
  }
  console.log(
    `setup-scheduler: dry run complete — ${payloads.length} payloads, none sent.`,
  );
  process.exit(0);
}

// ---- Live run ---------------------------------------------------------------

/**
 * @param {string} method
 * @param {string} apiPath
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
async function api(method, apiPath, body) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(`${API_BASE}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 5) {
      console.log(
        `  … 429 rate-limited by cron-job.org, waiting 30 s (attempt ${attempt}/4)`,
      );
      await sleep(30_000);
      continue;
    }
    if (res.status === 401) {
      throw new Error(
        "401 Unauthorized from cron-job.org — check CRONJOB_API_KEY (Console → Settings → API)",
      );
    }
    if (res.status === 403) {
      throw new Error(
        "403 Forbidden from cron-job.org — the API key lacks permission for this operation",
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `${method} ${apiPath} failed: HTTP ${res.status}${text === "" ? "" : ` — ${text.slice(0, 300)}`}`,
      );
    }
    return res.json();
  }
}

try {
  console.log(`setup-scheduler: listing existing jobs at ${API_BASE}/jobs …`);
  const listing = await api("GET", "/jobs");
  /** @type {Array<{ jobId: number, title?: string }>} */
  const jobs = Array.isArray(listing?.jobs) ? listing.jobs : [];
  const byTitle = new Map(
    jobs
      .filter(
        (j) => typeof j.title === "string" && j.title.startsWith(TITLE_PREFIX),
      )
      .map((j) => [j.title, j]),
  );
  console.log(
    `setup-scheduler: found ${jobs.length} jobs on the account, ${byTitle.size} with the "${TITLE_PREFIX}" prefix.`,
  );

  const toCreate = payloads.filter(({ spec }) => !byTitle.has(jobTitle(spec)));
  if (toCreate.length > 1) {
    console.log(
      `setup-scheduler: ${toCreate.length} jobs to create — cron-job.org allows 5 creates/minute, so this run is throttled (~13 s between creates).`,
    );
  }

  let created = 0;
  let updated = 0;
  for (const { spec, payload } of payloads) {
    const existing = byTitle.get(payload.job.title);
    if (existing !== undefined) {
      await api("PATCH", `/jobs/${existing.jobId}`, payload);
      updated += 1;
      console.log(
        `  updated  ${payload.job.title}  (jobId ${existing.jobId}, cron "${spec.schedule}" UTC)`,
      );
      await sleep(1_200);
    } else {
      const response = await api("PUT", "/jobs", payload);
      created += 1;
      console.log(
        `  created  ${payload.job.title}  (jobId ${response?.jobId ?? "?"}, cron "${spec.schedule}" UTC)`,
      );
      // PUT /jobs: max 1/s AND 5/min — 13 s keeps us under both.
      if (created < toCreate.length) await sleep(13_000);
      else await sleep(1_200);
    }
  }

  console.log(
    `\nsetup-scheduler: done — ${created} created, ${updated} updated, ${payloads.length} total. ` +
      "Verify at https://console.cron-job.org (each job's history should show 200s on the next tick).",
  );
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
