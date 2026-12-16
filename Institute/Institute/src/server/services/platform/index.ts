import "server-only";

/**
 * Runtime entry point for the platform service. The `server-only` guard lives
 * HERE (not in provision-institute.ts) because prisma/seed/provision.ts
 * executes the provisioning service under tsx — outside any React server
 * context — per 02 §17.2 ("the seed scripts call this service; production
 * calls the same service").
 */
export {
  provisionInstitute,
  hashPassword,
  DEFAULT_SEQUENCE_KINDS,
  SYSTEM_EXPENSE_CATEGORIES,
  type ProvisionActor,
  type ProvisionInstituteInput,
  type ProvisionInstituteResult,
} from "./provision-institute";
