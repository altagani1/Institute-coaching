import { decryptPii } from "@/server/crypto/pii";
import type { TenantTransaction } from "@/server/db/rls";
import type { EventRecipient } from "@/server/services/notifications/registry";

/**
 * Shared audience resolvers (09 §3.1) — declarative audience specs resolve
 * to concrete recipients AT FAN-OUT TIME against current data, so a student
 * who changed section between emit and fan-out gets the current truth.
 *
 * Guardians are not login users (09 §2.2): they exist only as SMS targets.
 * Phone numbers live encrypted (`student_phones.phone_enc`, 04 §6.7) and are
 * decrypted here into the E.164 snapshot the notification row preserves as
 * evidence of what was actually dialed.
 */

/** Staff roles resolvable as in-app/push audiences. */
export type StaffRole = "admin" | "teacher" | "receptionist";

/** `{ kind: 'institute_role', role }` → active users of those roles. */
export async function resolveRoleUsers(
  tx: TenantTransaction,
  roles: readonly StaffRole[],
): Promise<EventRecipient[]> {
  const users = await tx.user.findMany({
    where: { role: { in: [...roles] }, status: "active", deletedAt: null },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return users.map((user) => ({ userId: user.id }));
}

/** One student's reachable guardian phone, resolved per 08 §3.2. */
export interface GuardianSmsTarget {
  studentId: string;
  /** `guardians.id` — `notifications.recipient_id` for the row. */
  guardianId: string;
  /** Decrypted E.164 snapshot. */
  phoneE164: string;
  /** Blind index of the phone — the cross-sibling grouping key (09 §5.2). */
  phoneHash: string;
}

/**
 * `{ kind: 'guardians_of_student' }` for a batch of students: each active
 * student resolves to its PRIMARY guardian's phone (SMS-first market — the
 * parent is the reachable endpoint, 08 §3.2), falling back to any
 * sms-enabled phone on file. Students with no guardian row or no sms-enabled
 * phone are absent from the result (nothing to dial — the caller decides
 * whether that is a skip or a no-op).
 */
export async function resolveGuardianSmsTargets(
  tx: TenantTransaction,
  studentIds: readonly string[],
): Promise<Map<string, GuardianSmsTarget>> {
  const targets = new Map<string, GuardianSmsTarget>();
  if (studentIds.length === 0) return targets;

  const [guardians, phones] = await Promise.all([
    tx.guardian.findMany({
      where: { studentId: { in: [...studentIds] }, deletedAt: null },
      select: { id: true, studentId: true, isPrimary: true },
      orderBy: { createdAt: "asc" },
    }),
    tx.studentPhone.findMany({
      where: {
        studentId: { in: [...studentIds] },
        deletedAt: null,
        smsEnabled: true,
      },
      select: {
        studentId: true,
        guardianId: true,
        phoneEnc: true,
        phoneHash: true,
        isPrimary: true,
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const guardiansByStudent = new Map<string, typeof guardians>();
  for (const guardian of guardians) {
    const list = guardiansByStudent.get(guardian.studentId) ?? [];
    list.push(guardian);
    guardiansByStudent.set(guardian.studentId, list);
  }
  const phonesByStudent = new Map<string, typeof phones>();
  for (const phone of phones) {
    const list = phonesByStudent.get(phone.studentId) ?? [];
    list.push(phone);
    phonesByStudent.set(phone.studentId, list);
  }

  for (const studentId of studentIds) {
    const studentGuardians = guardiansByStudent.get(studentId) ?? [];
    const studentPhones = phonesByStudent.get(studentId) ?? [];
    if (studentGuardians.length === 0 || studentPhones.length === 0) continue;

    const primaryGuardian = studentGuardians.find((g) => g.isPrimary);
    // Preference order: primary guardian's primary phone → primary
    // guardian's any phone → the student's primary phone → first phone.
    const phone =
      (primaryGuardian !== undefined
        ? (studentPhones.find(
            (p) => p.guardianId === primaryGuardian.id && p.isPrimary,
          ) ?? studentPhones.find((p) => p.guardianId === primaryGuardian.id))
        : undefined) ??
      studentPhones.find((p) => p.isPrimary) ??
      studentPhones[0];
    if (phone === undefined) continue;

    const guardianId =
      phone.guardianId ?? primaryGuardian?.id ?? studentGuardians[0]?.id;
    if (guardianId === undefined) continue;

    targets.set(studentId, {
      studentId,
      guardianId,
      phoneE164: decryptPii(phone.phoneEnc),
      phoneHash: phone.phoneHash,
    });
  }
  return targets;
}
