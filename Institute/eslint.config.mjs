import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import tseslint from "typescript-eslint";
import boundaries from "eslint-plugin-boundaries";
import jsxA11y from "eslint-plugin-jsx-a11y";
import tanstackQuery from "@tanstack/eslint-plugin-query";

/**
 * Feature module keys (ADR-10). A feature may import shared code and its own
 * folder — never another feature's internals, and never `src/server` except
 * through its own `actions.ts` / `queries.ts` boundary files.
 */
const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // eslint-config-next already registers the "jsx-a11y" plugin namespace, so
  // apply the recommended rule set without redefining the plugin.
  {
    files: ["**/*.{js,jsx,ts,tsx}"],
    rules: { ...jsxA11y.flatConfigs.recommended.rules },
  },
  ...tanstackQuery.configs["flat/recommended"],

  // Type-checked linting, scoped to src/ (config files stay un-type-checked).
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Allow intentionally-unused args/vars prefixed with underscore.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },

  // Tier-1 vendored shadcn/ui primitives (06 §3.1): upstream code is kept
  // as close to the registry source as possible so re-generation diffs stay
  // reviewable. Rules that upstream violates (recharts' loose typings, the
  // focus-passthrough wrapper, content-by-composition anchors) are relaxed
  // HERE rather than patched file-by-file. Tier-2/3 code gets no such pass.
  {
    files: ["src/components/ui/**/*.tsx"],
    rules: {
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      "jsx-a11y/click-events-have-key-events": "off",
      "jsx-a11y/no-noninteractive-element-interactions": "off",
      "jsx-a11y/anchor-has-content": "off",
    },
  },

  // Architectural boundaries (ADR-1), scoped to src/.
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    plugins: { boundaries },
    settings: {
      "boundaries/root-path": import.meta.dirname,
      "boundaries/legacy-warnings": false,
      "boundaries/elements": [
        // Order matters: first match wins. Boundary files before the
        // catch-all feature element.
        {
          type: "feature-boundary",
          mode: "file",
          pattern: [
            "src/features/*/actions.ts",
            "src/features/*/queries.ts",
          ],
          capture: ["feature"],
        },
        {
          // "One schema, two parses" (ADR-9, 03 §1.4): a module's Zod
          // schemas are shared with the server core (Server Actions AND the
          // sync rebase handlers parse the same shapes).
          type: "feature-schemas",
          mode: "file",
          // Single-file form OR a schemas/ directory for modules whose
          // contract splits across owners (fees: payments + billing halves).
          pattern: ["src/features/*/schemas.ts", "src/features/*/schemas/*.ts"],
          capture: ["feature"],
        },
        {
          // The teacher portal (07 §7) is a COMPOSITION surface: it owns no
          // tables/endpoints and re-exposes other modules' components and
          // hooks with the teacher scope pre-bound ("no duplicated UI
          // trees"). It is the ONE sanctioned feature → feature edge.
          type: "feature-portal",
          pattern: "src/features/portal",
        },
        { type: "features", pattern: "src/features/*", capture: ["feature"] },
        { type: "server", pattern: "src/server" },
        { type: "lib", pattern: "src/lib" },
        {
          // The module-kit contribution point (Stage C contract): feature
          // `mutations.offline.ts` files register themselves here — the ONE
          // sanctioned offline → features edge.
          type: "offline-bootstrap",
          mode: "file",
          pattern: ["src/offline/bootstrap-registrations.ts"],
        },
        {
          // The offline shell (05 §1.4): the /shell document's route-map +
          // router. Like `app`, it is a ROUTING/composition surface — it
          // renders the same feature screens the real routes render (and the
          // app-layer tab seams), so it may import features and app.
          type: "offline-shell",
          pattern: "src/offline/shell",
        },
        { type: "offline", pattern: "src/offline" },
        { type: "components", pattern: "src/components" },
        { type: "hooks", pattern: "src/hooks" },
        { type: "stores", pattern: "src/stores" },
        { type: "app", pattern: "src/app" },
      ],
    },
    rules: {
      "boundaries/dependencies": [
        "error",
        {
          default: "disallow",
          message:
            "${file.type} is not allowed to import ${dependency.type} (see ADR-1 module boundaries)",
          policies: [
            {
              // Features: shared code + their own folder only. `offline` is
              // allowed because feature hooks are the designated outbox/Dexie
              // write+read path (06 §1: "feature hooks/ are the only files
              // that touch src/offline").
              from: { element: { type: "features" } },
              allow: [
                {
                  element: {
                    type: ["features", "feature-boundary", "feature-schemas"],
                    captured: { feature: "${from.feature}" },
                  },
                },
                {
                  element: {
                    type: ["lib", "components", "hooks", "stores", "offline"],
                  },
                },
              ],
            },
            {
              // Portal composition (07 §7): may read other features'
              // components/hooks/schemas — but not their actions/queries
              // boundary files directly (reused components carry their own
              // Server Actions), and never src/server.
              from: { element: { type: "feature-portal" } },
              allow: [
                {
                  element: {
                    type: ["features", "feature-schemas", "feature-portal"],
                  },
                },
                {
                  element: {
                    type: ["lib", "components", "hooks", "stores", "offline"],
                  },
                },
              ],
            },
            {
              // A feature's actions.ts / queries.ts are its only gateway to
              // the server core.
              from: { element: { type: "feature-boundary" } },
              allow: [
                {
                  element: {
                    type: ["features", "feature-boundary", "feature-schemas"],
                    captured: { feature: "${from.feature}" },
                  },
                },
                { element: { type: ["server", "lib"] } },
              ],
            },
            {
              // Module Zod schemas are leaf contracts: shared code only
              // (plus their own feature's schema siblings — the schemas/
              // directory form re-exports through an index barrel).
              from: { element: { type: "feature-schemas" } },
              allow: [
                { element: { type: ["lib"] } },
                {
                  element: {
                    type: "feature-schemas",
                    captured: { feature: "${from.feature}" },
                  },
                },
              ],
            },
            {
              // Server may import module SCHEMAS (one schema, two parses —
              // ADR-9/03 §1.4: Server Actions and sync rebase handlers parse
              // the same feature-owned shapes) but never feature internals.
              from: { element: { type: "server" } },
              allow: { element: { type: ["server", "lib", "feature-schemas"] } },
            },
            {
              from: { element: { type: "offline" } },
              allow: {
                element: { type: ["offline", "offline-bootstrap", "lib"] },
              },
            },
            {
              // The offline shell composes like the routing shell does
              // (05 §1.4: pattern → lazy feature screen; app-layer tab seams
              // are reused so cross-feature composition stays in one place).
              from: { element: { type: "offline-shell" } },
              allow: {
                element: {
                  type: [
                    "offline",
                    "offline-shell",
                    "features",
                    "feature-portal",
                    "components",
                    "hooks",
                    "stores",
                    "lib",
                    "app",
                  ],
                },
              },
            },
            {
              // The Stage-C contribution point: one side-effect import line
              // per module's mutations.offline.ts (the ONLY offline →
              // features edge, by module-kit contract).
              from: { element: { type: "offline-bootstrap" } },
              allow: {
                element: { type: ["offline", "features", "feature-schemas", "lib"] },
              },
            },
            {
              // `offline` is allowed for the sync-status surfaces: 06 §6.3
              // makes Dexie sync_state/outbox (via liveQuery) the OWNER of
              // sync status, rendered by Tier-2 components (<SyncStatus>,
              // <OfflineBanner>) — zustand is banned for this state.
              // `offline-shell` covers the SW manager's shell warmup call
              // (05 §1.4 — precache the offline screens' chunks).
              from: { element: { type: "components" } },
              allow: {
                element: {
                  type: [
                    "components",
                    "lib",
                    "hooks",
                    "stores",
                    "offline",
                    "offline-shell",
                  ],
                },
              },
            },
            {
              // `offline` backs the 05 §7 offline permission fallback:
              // use-permission.ts reads the session-cache snapshot role when
              // the network session is unavailable (offline shell boot).
              from: { element: { type: "hooks" } },
              allow: { element: { type: ["hooks", "lib", "stores", "offline"] } },
            },
            {
              from: { element: { type: "stores" } },
              allow: { element: { type: ["stores", "lib"] } },
            },
            {
              // Routing shell composes everything (incl. the offline shell's
              // router at /shell — 05 §1.4).
              from: { element: { type: "app" } },
              allow: {
                element: {
                  type: [
                    "app",
                    "features",
                    "feature-portal",
                    "feature-boundary",
                    "components",
                    "lib",
                    "hooks",
                    "stores",
                    "server",
                    "offline",
                    "offline-shell",
                  ],
                },
              },
            },
          ],
        },
      ],
    },
  },

  // Tests may cross layer boundaries: contract-pinning suites deliberately
  // import both sides of a boundary (e.g. the client sync engine pins its
  // role-bucket list against src/server/services/sync/buckets.ts).
  {
    files: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "src/**/*.itest.ts",
      "src/test/**",
    ],
    rules: { "boundaries/dependencies": "off" },
  },

  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Project additions:
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
    // Generated service worker bundle (scripts/build-sw.mjs, gitignored).
    "public/sw.js",
  ]),
]);

export default eslintConfig;
