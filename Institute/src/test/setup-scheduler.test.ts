/**
 * Pins the pure payload mapping behind `scripts/setup-scheduler.mjs` — the
 * external-scheduler replacement for the removed `vercel.json` crons
 * (docs/ops/scheduler.md). Pure functions only; no network, no env.
 */
import { describe, expect, it } from "vitest";
import {
  CRON_JOBS,
  TITLE_PREFIX,
  buildAllJobPayloads,
  buildJobPayload,
  cronFieldToArray,
  jobTitle,
  parseCronExpression,
} from "../../scripts/setup-scheduler.lib.mjs";

const OPTIONS = { appUrl: "https://erp.example.com", cronSecret: "s3cret" };

describe("CRON_JOBS catalog", () => {
  it("preserves the former vercel.json crons block exactly", () => {
    expect(CRON_JOBS).toEqual([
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
  });
});

describe("parseCronExpression", () => {
  it('maps "* * * * *" to all-wildcard ([-1]) arrays', () => {
    expect(parseCronExpression("* * * * *")).toEqual({
      minutes: [-1],
      hours: [-1],
      mdays: [-1],
      months: [-1],
      wdays: [-1],
    });
  });

  it('expands "*/5 * * * *" to every-5-minutes', () => {
    expect(parseCronExpression("*/5 * * * *").minutes).toEqual([
      0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55,
    ]);
  });

  it('maps "30 * * * *" and "0 * * * *" to single-minute hourly ticks', () => {
    expect(parseCronExpression("30 * * * *")).toEqual({
      minutes: [30],
      hours: [-1],
      mdays: [-1],
      months: [-1],
      wdays: [-1],
    });
    expect(parseCronExpression("0 * * * *").minutes).toEqual([0]);
  });

  it("supports lists and ranges, deduplicated and sorted", () => {
    expect(parseCronExpression("15,0,15 8-10 * * *")).toMatchObject({
      minutes: [0, 15],
      hours: [8, 9, 10],
    });
  });

  it("rejects malformed expressions", () => {
    expect(() => parseCronExpression("* * * *")).toThrow(/five-field/);
    expect(() => parseCronExpression("* * * * * *")).toThrow(/five-field/);
    expect(() => parseCronExpression("60 * * * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("@hourly * * * *")).toThrow(
      /unsupported cron token/,
    );
  });
});

describe("cronFieldToArray", () => {
  const wdays = { name: "wdays", min: 0, max: 7 };

  it("normalizes cron's Sunday alias 7 to cron-job.org's 0", () => {
    expect(cronFieldToArray("7", wdays)).toEqual([0]);
    expect(cronFieldToArray("5-7", wdays)).toEqual([0, 5, 6]);
  });
});

describe("buildJobPayload", () => {
  it("produces the exact cron-job.org PUT /jobs body", () => {
    const spec = CRON_JOBS.find(
      (job) => job.path === "/api/v1/cron/dispatch-announcements",
    );
    expect(spec).toBeDefined();
    expect(buildJobPayload(spec!, OPTIONS)).toEqual({
      job: {
        title: "institute-erp:dispatch-announcements",
        url: "https://erp.example.com/api/v1/cron/dispatch-announcements",
        enabled: true,
        saveResponses: true,
        requestMethod: 0,
        schedule: {
          timezone: "UTC",
          expiresAt: 0,
          minutes: [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55],
          hours: [-1],
          mdays: [-1],
          months: [-1],
          wdays: [-1],
        },
        extendedData: {
          headers: { Authorization: "Bearer s3cret" },
        },
      },
    });
  });

  it("strips trailing slashes off the app URL before joining", () => {
    const payload = buildJobPayload(
      { path: "/api/v1/cron/dispatch-outbox", schedule: "* * * * *" },
      { ...OPTIONS, appUrl: "https://erp.example.com/" },
    );
    expect(payload.job.url).toBe(
      "https://erp.example.com/api/v1/cron/dispatch-outbox",
    );
  });

  it("pins the timezone to UTC on every job (Vercel-cron semantics)", () => {
    for (const payload of buildAllJobPayloads(OPTIONS)) {
      expect(payload.job.schedule.timezone).toBe("UTC");
      expect(payload.job.schedule.expiresAt).toBe(0);
      expect(payload.job.enabled).toBe(true);
      expect(payload.job.requestMethod).toBe(0); // GET
      expect(payload.job.extendedData.headers).toEqual({
        Authorization: "Bearer s3cret",
      });
    }
  });

  it("rejects a missing CRON_SECRET or malformed app URL", () => {
    const spec = {
      path: "/api/v1/cron/dispatch-outbox",
      schedule: "* * * * *",
    };
    expect(() =>
      buildJobPayload(spec, { appUrl: OPTIONS.appUrl, cronSecret: "" }),
    ).toThrow(/CRON_SECRET/);
    expect(() =>
      buildJobPayload(spec, { appUrl: "not a url", cronSecret: "x" }),
    ).toThrow(/--app-url/);
    expect(() =>
      buildJobPayload(spec, { appUrl: "ftp://x.test", cronSecret: "x" }),
    ).toThrow(/http/);
  });
});

describe("buildAllJobPayloads", () => {
  it("returns 9 payloads with unique prefixed titles matching the catalog", () => {
    const payloads = buildAllJobPayloads(OPTIONS);
    expect(payloads).toHaveLength(9);
    const titles = payloads.map((payload) => payload.job.title);
    expect(new Set(titles).size).toBe(9);
    for (const title of titles)
      expect(title.startsWith(TITLE_PREFIX)).toBe(true);
    expect(titles).toEqual(CRON_JOBS.map((spec) => jobTitle(spec)));
  });
});
