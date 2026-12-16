/**
 * App-start registration bootstrap — imported exactly once by
 * `SyncProvider` (`src/offline/use-sync.ts`) so every offline mutation
 * type, master-table whitelist entry and ack applier is registered before
 * the engine hydrates or any screen enqueues.
 *
 * ## MODULE AGENTS: add exactly ONE import line for your module below.
 *
 * ```ts
 * import "@/features/<module>/mutations.offline";
 * ```
 *
 * That file registers your contributions via `@/offline/register` (see its
 * doc comment for the full contract). This is the ONLY shared client file a
 * module edits — one line, append-only within the feature block, trivially
 * mergeable across parallel module branches.
 */

// NOTE: this file IS the sanctioned offline→features seam (module-kit
// contract) — eslint.config.mjs models it as the `offline-bootstrap`
// element, which alone may import `features`.

// ─── Engine core (Stage C): generic master.create/master.update pair, the
//     Stage-C master-table whitelist, and the master ack applier. ───────────
import "@/offline/mutation-registry";
import "@/offline/sync-client";

// ─── Feature contributions (one import line per module, alphabetical) ──────
import "@/features/attendance/mutations.offline";
import "@/features/classes/mutations.offline";
import "@/features/expenses/mutations.offline";
import "@/features/fees/mutations.offline";
import "@/features/marks/mutations.offline";
import "@/features/students/mutations.offline";
import "@/features/subjects/mutations.offline";
import "@/features/teachers/mutations.offline";
