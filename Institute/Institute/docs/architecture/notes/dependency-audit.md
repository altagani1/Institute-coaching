# Dependency audit — triage (Stage H)

**Date:** 2026-07-27 · **Tooling:** `npm audit` / `npm audit --omit=dev` (npm 10, lockfile v3)

## Summary

| Scope | Reported | Fixed non-breaking | Deferred |
| --- | --- | --- | --- |
| Production (`--omit=dev`) | 20 (5 moderate, 15 high) | 0 | 20 |
| Full tree | 29 (5 moderate, 24 high) | 0 | 29 |

`npm audit fix` (without `--force`) is a **no-op** on this tree: every fix npm can compute requires a breaking change, and its suggestions are in fact *downgrades* (`next@9.3.3`, `exceljs@3.4.0`, `prisma@7.8.0`, `shadcn@3.8.3`) — artifacts of the resolver walking backwards to escape a vulnerable transitive range. None were taken (policy: no major bumps, no downgrades in the final stage). Every finding below is a **transitive** dependency; no direct dependency is vulnerable.

Counts are npm's per-package tallies, so one advisory in a shared transitive (e.g. `brace-expansion`) fans out across many "vulnerable" parents.

## Deferred findings — risk assessment

### Production-visible chains (`--omit=dev`)

| Advisory | Package / path | Severity | Why deferred / not reachable |
| --- | --- | --- | --- |
| [GHSA-mh99-v99m-4gvg](https://github.com/advisories/GHSA-mh99-v99m-4gvg) — brace-expansion DoS via unbounded expansion | `exceljs@4.4.0 → archiver → archiver-utils → glob → minimatch → brace-expansion@2.1.2/1.1.16` | high | brace-expansion only runs when a *glob pattern* is expanded. Our exceljs use (XLSX report export, `src/server/exports`) writes workbooks to buffers — the `archiver.glob()` disk-globbing path never executes, and no attacker-controlled string is ever used as a glob pattern. Fix requires exceljs to move off archiver 7; revisit when exceljs ships one. |
| [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq) — uuid missing buffer bounds check (v3/v5/v6 with `buf`) | `exceljs → uuid@8.3.2` (nested copy) | moderate | Vulnerable code path is `v3/v5/v6(name, ns, buf)`; exceljs calls `v4()` with no buffer argument. Our own top-level `uuid@14` is not affected. |
| [GHSA-frvp-7c67-39w9](https://github.com/advisories/GHSA-frvp-7c67-39w9) — @hono/node-server path traversal in `serve-static` on **Windows** | `shadcn → @modelcontextprotocol/sdk → @hono/node-server` | moderate | `shadcn` is a code-generator CLI, never imported by application code and never in the runtime bundle; additionally the advisory is Windows-only and we deploy on Linux (Vercel). Hygiene follow-up (not done now to avoid churn): move `shadcn` to `devDependencies`, which removes this entire chain from the production audit. |
| [GHSA-qx2v-qp2m-jg93](https://github.com/advisories/GHSA-qx2v-qp2m-jg93) / [GHSA-6g55-p6wh-862q](https://github.com/advisories/GHSA-6g55-p6wh-862q) / [GHSA-r28c-9q8g-f849](https://github.com/advisories/GHSA-r28c-9q8g-f849) — postcss XSS / sourceMappingURL file read | `next@16.2.12 → postcss` (nested copy) | high | Build-time only: postcss processes **our own** checked-in stylesheets during `next build`; it never touches request-time or user-controlled input. Ships inside Next — resolved whenever Next bumps its vendored postcss; not independently overridable without forking Next's resolution. |
| [GHSA-f88m-g3jw-g9cj](https://github.com/advisories/GHSA-f88m-g3jw-g9cj) — sharp inherited libvips CVEs (2026-33327/33328/35590/35591) | `next@16.2.12 → sharp@0.34.5` | high | The one finding with a real (if narrow) runtime surface: sharp backs `next/image` optimization. Exposure is bounded because `images.remotePatterns` is `[]` (remote URLs are rejected) — the optimizer only processes first-party, checked-in assets today. **Watch item:** if user-uploaded photos are ever routed through `next/image`, re-assess immediately. Fixed by Next adopting sharp ≥ 0.35; take the next Next patch/minor that includes it. |
| [GHSA-5qjj-4xww-7phc](https://github.com/advisories/GHSA-5qjj-4xww-7phc) — valibot `flatten()` throw on inherited property names | `@hookform/resolvers@5.5.7 → valibot@1.2.0` | moderate | We use the Zod resolver exclusively; `@hookform/resolvers` ships per-library entry points and the valibot resolver is never imported (tree-shaken out of the bundle). Worst case is a thrown error (DoS-shaped), in code we never execute. |
| [GHSA-c96f-x56v-gq3h](https://github.com/advisories/GHSA-c96f-x56v-gq3h) — find-my-way HTTP/2 DDoS | `prisma → @prisma/dev → find-my-way` (npm attributes it to the prod graph via the `prisma` peer link) | high | `@prisma/dev` is the Prisma CLI's local dev server; it never runs in production (Vercel runs the generated client only). CLI-only chain — fixed whenever Prisma bumps it. |

### Dev-only chains (full `npm audit` minus the above)

| Advisory | Package / path | Severity | Why deferred |
| --- | --- | --- | --- |
| GHSA-mh99-v99m-4gvg (brace-expansion, as above) | `eslint` / `eslint-config-next` / `eslint-plugin-{import,react,jsx-a11y}` / `@eslint/{eslintrc,config-array}` → `minimatch@3.1.5 → brace-expansion@1.1.16`; `testcontainers → archiver → … → brace-expansion@2.1.2` | high | Lint and test tooling globbing **our own repo paths** on developer machines/CI — no untrusted input reaches the expansion. Resolves as the ESLint ecosystem bumps minimatch; not worth `overrides` churn for tooling. |

## Policy going forward

- Re-run `npm audit --omit=dev` at every release; anything **new** in the production scope gets triaged before deploy.
- Take fixes as parents publish them (Next → sharp/postcss; exceljs → archiver; Prisma → @prisma/dev) rather than forcing lockfile `overrides` that the next `npm ci` upgrade will silently fight.
- The roadmap's standing controls (12 §2.7): audit + osv-scanner per PR, Renovate security PRs, gitleaks.
