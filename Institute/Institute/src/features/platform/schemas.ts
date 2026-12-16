import { z } from "zod";

/**
 * Platform-module input schemas (Zod 4). Shared by the Server Actions
 * (authoritative parse) and the client forms (zodResolver) so validation
 * copy and rules can never drift.
 */

/** kebab-case, URL/subdomain-safe (02 §2 `uq_institutes_slug`). */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Runtime IANA-timezone check (works in Node and every evergreen browser). */
function isValidTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const instituteNameSchema = z
  .string()
  .trim()
  .min(2, "Institute name needs at least 2 characters.")
  .max(120, "Institute name can be at most 120 characters.");

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, "Slug needs at least 2 characters.")
  .max(50, "Slug can be at most 50 characters.")
  .regex(
    SLUG_PATTERN,
    "Use lowercase letters, digits and single hyphens (e.g. alfalah-academy).",
  );

export const timezoneSchema = z
  .string()
  .trim()
  .refine(isValidTimezone, "Enter a valid IANA timezone (e.g. Asia/Karachi).");

export const adminEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email("Enter a valid email address."));

export const adminFullNameSchema = z
  .string()
  .trim()
  .min(2, "Full name needs at least 2 characters.")
  .max(120, "Full name can be at most 120 characters.");

export const instituteUserRoleSchema = z.enum([
  "admin",
  "teacher",
  "receptionist",
]);
export type InstituteUserRole = z.infer<typeof instituteUserRoleSchema>;

/**
 * Create-institute wizard → `provisionInstitute` service (02 §17.2).
 * `timezone` is required here (the form defaults it to Asia/Karachi) so the
 * schema's input and output types stay identical — which keeps
 * `zodResolver`'s field-values type aligned with `useForm`'s.
 */
export const createInstituteSchema = z.object({
  name: instituteNameSchema,
  slug: slugSchema,
  timezone: timezoneSchema,
  adminEmail: adminEmailSchema,
  adminFullName: adminFullNameSchema,
});
export type CreateInstituteInput = z.input<typeof createInstituteSchema>;

/** Add an institute account with one of the predefined tenant roles. */
export const provisionInstituteUserSchema = z.object({
  instituteId: z.uuid(),
  email: adminEmailSchema,
  fullName: adminFullNameSchema,
  role: instituteUserRoleSchema,
});
export type ProvisionInstituteUserInput = z.input<
  typeof provisionInstituteUserSchema
>;

/** Reset an institute user's password to a fresh one-time temp password. */
export const resetInstituteUserPasswordSchema = z.object({
  instituteId: z.uuid(),
  userId: z.uuid(),
});
export type ResetInstituteUserPasswordInput = z.input<
  typeof resetInstituteUserPasswordSchema
>;

export const setInstituteUserRoleSchema = z.object({
  instituteId: z.uuid(),
  userId: z.uuid(),
  role: instituteUserRoleSchema,
});
export type SetInstituteUserRoleInput = z.input<
  typeof setInstituteUserRoleSchema
>;

export const deactivateInstituteUserSchema = z.object({
  instituteId: z.uuid(),
  userId: z.uuid(),
});
export type DeactivateInstituteUserInput = z.input<
  typeof deactivateInstituteUserSchema
>;

/** Suspend / reactivate an institute (status flip, audited). */
export const setInstituteStatusSchema = z.object({
  instituteId: z.uuid(),
  status: z.enum(["active", "suspended"]),
});
export type SetInstituteStatusInput = z.input<typeof setInstituteStatusSchema>;

/** Audited impersonation start (ADR-2; reason is mandatory, 04 §1.7). */
export const startImpersonationSchema = z.object({
  instituteId: z.uuid(),
  reason: z
    .string()
    .trim()
    .min(5, "Give a short reason (at least 5 characters) — it is audited.")
    .max(500, "Keep the reason under 500 characters."),
});
export type StartImpersonationInput = z.input<typeof startImpersonationSchema>;

/** Derive a slug suggestion from an institute name (client convenience). */
export function suggestSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip combining diacritics
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
}
