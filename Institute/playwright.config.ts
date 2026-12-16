import { defineConfig, devices } from "@playwright/test";

/**
 * E2E harness (12-roadmap §2.5): a single Chromium project against a
 * PRODUCTION build (`next build` first — the webServer only runs
 * `next start`) and the local docker Postgres seeded with the demo
 * institute (`e2e/global-setup.ts` reseeds when the marker is absent).
 *
 * - `setup` project signs in through the real login UI for the admin and
 *   teacher roles and persists storage states under `e2e/.auth/`
 *   (gitignored); every spec picks its role via `test.use({ storageState })`.
 * - Specs create their own timestamped records and never depend on each
 *   other — safe to run fully parallel.
 * - Offline scenarios use `context.setOffline(true)`; the `@sw` reload test
 *   self-skips while `public/sw.js` has not been built.
 */
export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup",
  timeout: 90_000,
  // Mirror bootstraps (Dexie) and push-ack round-trips need patient
  // assertions; individual waits that must be longer say so explicitly.
  expect: { timeout: 15_000 },
  fullyParallel: true,
  retries: 1,
  forbidOnly: process.env.CI !== undefined,
  reporter: process.env.CI === undefined ? "list" : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://localhost:3000",
    trace: "on-first-retry",
  },
  projects: [
    { name: "setup", testMatch: /.*\.setup\.ts/ },
    {
      name: "chromium",
      testMatch: /.*\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    // The verifier builds first (`npm run build`); locally you can also just
    // leave a `npm run start` (or even `npm run dev`) running — the server
    // is reused when already listening.
    command: "npm run start",
    url: "http://localhost:3000",
    reuseExistingServer: true,
    timeout: 120_000,
    env: {
      // E2E must not consume the SHARED Upstash rate-limit counters (they
      // persist across runs and would wall repeated suite executions);
      // empty strings select the in-process limiter fallback.
      UPSTASH_REDIS_REST_URL: "",
      UPSTASH_REDIS_REST_TOKEN: "",
      // Parallel workers drive one server from one IP with fresh devices —
      // ×10 budgets keep prod semantics testable without 429 flake.
      RATE_LIMIT_RELAXED: "1",
    },
  },
});
