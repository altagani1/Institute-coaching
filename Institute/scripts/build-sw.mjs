/**
 * Service-worker build (05 §1.3, binding):
 *
 *   1. esbuild bundles `src/offline/sw.ts` → `public/sw.js` (iife, minified,
 *      ES2020, no source maps), `define`-ing `process.env.NODE_ENV`,
 *      `SW_BUILD` (scripts/build-id.mjs — git-sha/date id, also the app's
 *      NEXT_PUBLIC_CLIENT_BUILD via next.config.ts) and
 *      `LOCAL_SCHEMA_VERSION`.
 *   2. `@serwist/build` `injectManifest` replaces `self.__SW_MANIFEST` with
 *      the precache manifest: `public/` assets with content-hash revisions
 *      plus `additionalPrecacheEntries` — the `/shell` offline document,
 *      `/manifest.webmanifest` and `/favicon.ico`, all revisioned by
 *      `SW_BUILD` (they are Next-served routes outside the glob).
 *   3. Self-verifies the output (manifest injected, /shell present, no
 *      `process.env.NODE_ENV` literal left).
 *
 * `LOCAL_SCHEMA_VERSION` is read from `src/offline/db.ts` by REGEX on the
 * `export const CLIENT_SCHEMA_VERSION = <int>` line — decided over an
 * esbuild-evaluated constant module because db.ts's import graph (dexie,
 * zod) would need bundling/eval just to read one integer; the regex fails
 * the build loudly if the declaration ever changes shape.
 *
 * Wired as `"build": "node scripts/build-sw.mjs && next build"` — CI and
 * Vercel regenerate `public/sw.js` on every build; it is gitignored, never
 * committed. Usage: `node scripts/build-sw.mjs [buildId]` (or SW_BUILD env).
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { injectManifest } from "@serwist/build";
import { resolveBuildId } from "./build-id.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swSrc = path.join(root, "src/offline/sw.ts");
const swBundle = path.join(root, "public/.sw.bundle.mjs.tmp");
const swDest = path.join(root, "public/sw.js");

/** Regex-extract CLIENT_SCHEMA_VERSION (documented trade-off above). */
function readLocalSchemaVersion() {
  const dbSource = readFileSync(path.join(root, "src/offline/db.ts"), "utf8");
  const match = dbSource.match(
    /export const CLIENT_SCHEMA_VERSION\s*=\s*(\d+)\s*;/,
  );
  if (match === null) {
    throw new Error(
      "build-sw: could not find `export const CLIENT_SCHEMA_VERSION = <int>;` in src/offline/db.ts",
    );
  }
  return Number(match[1]);
}

const swBuild = process.argv[2] ?? resolveBuildId();
const localSchemaVersion = readLocalSchemaVersion();

// ---- 1. Bundle ------------------------------------------------------------

await build({
  entryPoints: [swSrc],
  outfile: swBundle,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    SW_BUILD: JSON.stringify(swBuild),
    LOCAL_SCHEMA_VERSION: JSON.stringify(localSchemaVersion),
  },
});

// ---- 2. Inject the precache manifest ---------------------------------------

const { count, size, warnings } = await injectManifest({
  swSrc: swBundle,
  swDest,
  globDirectory: path.join(root, "public"),
  globPatterns: ["**/*.{png,svg,ico,webp,jpg,jpeg,css,woff2,txt,json}"],
  globIgnores: ["sw.js", ".sw.bundle.mjs.tmp"],
  // Next-served routes outside public/: content changes with the build, so
  // the build id IS the revision (05 §1.5 row 1).
  additionalPrecacheEntries: [
    { url: "/shell", revision: swBuild },
    { url: "/manifest.webmanifest", revision: swBuild },
    { url: "/favicon.ico", revision: swBuild },
  ],
  maximumFileSizeToCacheInBytes: 2 * 1024 * 1024,
});
rmSync(swBundle, { force: true });
for (const warning of warnings) console.warn(`build-sw: ${warning}`);

// ---- 3. Self-verify the artifact -------------------------------------------

const output = readFileSync(swDest, "utf8");
const assertions = [
  [
    !output.includes("self.__SW_MANIFEST"),
    "precache manifest was not injected (self.__SW_MANIFEST still present)",
  ],
  [output.includes('"/shell"'), "the /shell precache entry is missing"],
  [
    output.includes(JSON.stringify(swBuild)),
    "SW_BUILD was not embedded in the bundle",
  ],
  [
    !output.includes("process.env.NODE_ENV"),
    "a literal process.env.NODE_ENV survived the define step",
  ],
  [
    output.includes("/api/v1/sync/"),
    "the /api/v1/sync/ bypass guard is missing from the bundle",
  ],
];
const failed = assertions.filter(([ok]) => !ok);
if (failed.length > 0) {
  rmSync(swDest, { force: true });
  throw new Error(
    `build-sw: output verification failed:\n${failed
      .map(([, message]) => `  - ${message}`)
      .join("\n")}`,
  );
}

// Stamp a trailing marker comment (grep-able build provenance).
writeFileSync(
  swDest,
  `${output}\n/* sw-build:${swBuild} schema:${localSchemaVersion} precache:${count} bytes:${size} */\n`,
);
console.log(
  `build-sw: public/sw.js ready — build ${swBuild}, schema v${localSchemaVersion}, ${count} precache entries (${size} bytes)`,
);
