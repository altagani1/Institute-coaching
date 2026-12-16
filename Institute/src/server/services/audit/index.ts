import "server-only";

/**
 * Runtime entry point for the audit service. The `server-only` guard lives
 * HERE (not in write-audit.ts) because the provisioning service — which the
 * demo seed executes under tsx, outside any React server context — imports
 * `./write-audit` directly (02 §17.2: one code path for seeded and
 * runtime-created institutes).
 */
export {
  writeAudit,
  type AuditEntry,
  type AuditSource,
  type AuditWriter,
} from "./write-audit";
