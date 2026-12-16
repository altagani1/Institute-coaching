import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Integration-test config (`npm run test:integration`): real Postgres via
 * @testcontainers/postgresql, suites named `*.itest.ts`. Kept separate from
 * vitest.config.ts so unit tests stay instant and coverage-free of
 * container-bound suites.
 */
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      // The `server-only` poison pill throws outside a React server
      // condition; stub it so src/server/db modules are importable here.
      "server-only": path.resolve(import.meta.dirname, "src/test/stubs/server-only.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.itest.ts"],
    globalSetup: ["src/test/integration/setup.ts"],
    // Container pull + boot dominate; individual assertions are fast.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: { enabled: false },
  },
});
