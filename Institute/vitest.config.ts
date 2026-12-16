import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      // The `server-only` poison pill throws outside a React server
      // condition; stub it so server modules stay unit-testable (same alias
      // as vitest.integration.config.ts).
      "server-only": path.resolve(
        import.meta.dirname,
        "src/test/stubs/server-only.ts",
      ),
    },
  },
  test: {
    environment: "node",
    globals: true,
    passWithNoTests: true,
    server: {
      deps: {
        // Process next-auth through Vite instead of Node's native ESM
        // loader: its `next/server` import only resolves through bundler
        // resolution (and this also lets suites vi.mock it — the shell
        // route-map test stubs the session layer).
        inline: ["next-auth"],
      },
    },
    setupFiles: ["src/test/setup.ts"],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/test/**"],
    },
  },
});
