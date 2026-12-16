import { execSync } from "node:child_process";

/**
 * The app build id (`SW_BUILD`, 05 §1.3/§6.2) — shared by scripts/build-sw.mjs
 * (embedded into public/sw.js and the /shell precache revision) and
 * next.config.ts (exposed as NEXT_PUBLIC_CLIENT_BUILD so sync requests carry
 * the SAME `clientBuild` the SW was stamped with).
 *
 * Format: `YYYY.MM.DD-<git short sha>` (e.g. `2026.07.26-a1b2c3d`) — the
 * zero-padded date prefix keeps `clientBuild >= minClientBuild` string
 * comparisons (426 gate) chronologically meaningful across deploys.
 *
 * Resolution order: explicit `SW_BUILD` env → Vercel commit sha → local git
 * sha → per-process timestamp suffix (last-resort dev fallback).
 */
export function resolveBuildId(now = new Date()) {
  const explicit = process.env.SW_BUILD;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;

  const date = [
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
  ].join(".");

  let sha = process.env.VERCEL_GIT_COMMIT_SHA ?? "";
  if (sha === "") {
    try {
      sha = execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
    } catch {
      sha = "";
    }
  }
  const suffix = sha !== "" ? sha.slice(0, 7) : String(now.getTime() % 1_000_000);
  return `${date}-${suffix}`;
}
