"use client";

import { useQuery } from "@tanstack/react-query";

import { AppError, type ErrorEnvelope } from "@/lib/errors";
import { hasPermission, type Permission, type Role } from "@/lib/permissions";
import { useLiveData } from "@/offline/read";
import { getOfflineSession } from "@/offline/session-cache";
import { useSyncContext } from "@/offline/use-sync";

import { studentKeys } from "./keys";
import type {
  GuardianRow,
  StudentBundle,
  StudentEnrollmentRow,
  StudentListRow,
  StudentPhoneRow,
  StudentRow,
  StudentSubjectRow,
} from "./types";

/**
 * Students read hooks (06 §6.1): every offline read is a Dexie live query
 * behind this hook layer — components never import `src/offline/db.ts`.
 * Notes/documents/PII are the module's ONLY React Query surfaces (online
 * enrichments per 06 §6.2); they never wrap a Dexie read.
 */

/* -------------------------------------------------------------------------- *
 * Session role (offline permission gating — ADR-5 catalog ships in-bundle)
 * -------------------------------------------------------------------------- */

export function useOfflineRole(): Role | undefined {
  const ctx = useSyncContext();
  return useLiveData(async () => {
    if (ctx === null) return undefined;
    return (await getOfflineSession(ctx.db))?.role;
  }, [ctx?.db.name]);
}

/** UI permission gate: hide what the role cannot do (server re-enforces). */
export function useCan(permission: Permission): boolean {
  const role = useOfflineRole();
  return role !== undefined && hasPermission(role, permission);
}

/* -------------------------------------------------------------------------- *
 * Mirror reads
 * -------------------------------------------------------------------------- */

const live = <T extends { deleted_at?: string | null }>(rows: T[]): T[] =>
  rows.filter((row) => row.deleted_at == null);

export interface StudentsFilter {
  batchId?: string;
  classId?: string;
  sectionId?: string;
  status?: string;
}

/**
 * The virtualized students list: students joined to their most relevant
 * enrollment (active first) plus the primary phone's last-4 — all local,
 * single pass over three tables (an institute can hold 5,000+ students).
 */
export function useStudentsIndex(
  filter: StudentsFilter,
  labels: {
    classNameById: ReadonlyMap<string, string>;
    sectionNameById: ReadonlyMap<string, string>;
    batchNameById: ReadonlyMap<string, string>;
  },
): StudentListRow[] | undefined {
  const ctx = useSyncContext();
  return useLiveData(async () => {
    if (ctx === null) return undefined;
    const db = ctx.db;
    const students = (await db.students.toArray()) as StudentRow[];
    const enrollments = (await db.enrollments.toArray()) as StudentEnrollmentRow[];
    const phones = (await db.student_phones.toArray()) as StudentPhoneRow[];

    const enrollmentByStudent = new Map<string, StudentEnrollmentRow>();
    for (const enrollment of live(enrollments)) {
      const existing = enrollmentByStudent.get(enrollment.student_id);
      if (
        existing === undefined ||
        (enrollment.status === "active" && existing.status !== "active") ||
        (enrollment.status === existing.status &&
          enrollment.enrolled_on > existing.enrolled_on)
      ) {
        enrollmentByStudent.set(enrollment.student_id, enrollment);
      }
    }
    const phoneByStudent = new Map<string, StudentPhoneRow>();
    for (const phone of live(phones)) {
      const existing = phoneByStudent.get(phone.student_id);
      if (existing === undefined || (phone.is_primary && !existing.is_primary)) {
        phoneByStudent.set(phone.student_id, phone);
      }
    }

    const rows: StudentListRow[] = [];
    for (const student of live(students)) {
      const enrollment = enrollmentByStudent.get(student.id);
      if (filter.status !== undefined && student.status !== filter.status) continue;
      if (filter.batchId !== undefined && enrollment?.batch_id !== filter.batchId) continue;
      if (filter.classId !== undefined && enrollment?.class_id !== filter.classId) continue;
      if (
        filter.sectionId !== undefined &&
        enrollment?.section_id !== filter.sectionId
      ) {
        continue;
      }
      const provisional = student.admission_no == null;
      const groupLabel =
        enrollment === undefined
          ? ""
          : [
              labels.classNameById.get(enrollment.class_id),
              labels.sectionNameById.get(enrollment.section_id),
            ]
              .filter(Boolean)
              .join(" – ");
      rows.push({
        id: student.id,
        name: student.full_name,
        fatherName: student.father_name ?? "",
        admission: student.admission_no ?? student._provisional_no ?? "",
        provisional,
        groupLabel,
        rollNo: enrollment?.roll_no ?? "",
        phoneLast4: phoneByStudent.get(student.id)?.phone_last4 ?? "",
        status: student.status,
        ...(student._pending === true ? { _pending: true } : {}),
        ...(enrollment === undefined ? {} : { enrollment }),
      });
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [
    ctx?.db.name,
    filter.batchId,
    filter.classId,
    filter.sectionId,
    filter.status,
    labels.classNameById,
    labels.sectionNameById,
    labels.batchNameById,
  ]);
}

/** Everything the profile page needs for one student, in one live query. */
export function useStudentBundle(
  studentId: string | undefined,
): StudentBundle | undefined {
  const ctx = useSyncContext();
  return useLiveData(async () => {
    if (ctx === null || studentId === undefined) return undefined;
    const db = ctx.db;
    const student = (await db.students.get(studentId)) as StudentRow | undefined;
    const guardians = (await db.guardians
      .where("student_id")
      .equals(studentId)
      .toArray()) as GuardianRow[];
    const phones = (await db.student_phones
      .where("student_id")
      .equals(studentId)
      .toArray()) as StudentPhoneRow[];
    const enrollments = (await db.enrollments
      .where("student_id")
      .equals(studentId)
      .toArray()) as StudentEnrollmentRow[];
    const liveEnrollments = live(enrollments).sort((a, b) =>
      a.enrolled_on < b.enrolled_on ? 1 : -1,
    );
    const active = liveEnrollments.find((row) => row.status === "active");
    const activeSubjects =
      active === undefined
        ? []
        : live(
            (await db.student_subjects
              .where("enrollment_id")
              .equals(active.id)
              .toArray()) as StudentSubjectRow[],
          );
    return {
      student: student?.deleted_at == null ? student : undefined,
      guardians: live(guardians).sort(
        (a, b) => Number(b.is_primary) - Number(a.is_primary),
      ),
      phones: live(phones),
      enrollments: liveEnrollments,
      activeSubjects,
    };
  }, [ctx?.db.name, studentId]);
}

/** Live head-count per (class, section, batch) — the capacity meter feed. */
export function useSectionOccupancy(
  target: { classId?: string; sectionId?: string; batchId?: string },
): number | undefined {
  const ctx = useSyncContext();
  return useLiveData(async () => {
    if (
      ctx === null ||
      target.classId === undefined ||
      target.sectionId === undefined ||
      target.batchId === undefined
    ) {
      return undefined;
    }
    const rows = (await ctx.db.enrollments
      .where("[class_id+section_id+batch_id]")
      .equals([target.classId, target.sectionId, target.batchId])
      .toArray()) as StudentEnrollmentRow[];
    return live(rows).filter((row) => row.status === "active").length;
  }, [ctx?.db.name, target.classId, target.sectionId, target.batchId]);
}

/** Advisory duplicate warning (07 §3.2 step 1): name+DOB / father heuristic.
 * The authoritative CNIC check runs server-side against the blind index —
 * the mirror stores CNIC encrypted, so exact matching is impossible here. */
export function useDuplicateSuspects(
  input: { fullName: string; dateOfBirth: string; fatherName: string },
): StudentRow[] | undefined {
  const ctx = useSyncContext();
  const name = input.fullName.trim().toLowerCase();
  const father = input.fatherName.trim().toLowerCase();
  return useLiveData(async () => {
    if (ctx === null || name.length < 3) return [];
    const students = (await ctx.db.students.toArray()) as StudentRow[];
    return live(students)
      .filter((student) => {
        const sameName = student.full_name.trim().toLowerCase() === name;
        if (!sameName) return false;
        if (input.dateOfBirth !== "" && student.date_of_birth === input.dateOfBirth) {
          return true;
        }
        return (
          father !== "" &&
          (student.father_name ?? "").trim().toLowerCase() === father
        );
      })
      .slice(0, 5);
  }, [ctx?.db.name, name, input.dateOfBirth, father]);
}

/* -------------------------------------------------------------------------- *
 * Online enrichments (React Query → GET Route Handlers, 06 §6.2)
 * -------------------------------------------------------------------------- */

async function fetchData<T>(path: string): Promise<T> {
  const response = await fetch(path, { headers: { accept: "application/json" } });
  const payload = (await response.json().catch(() => undefined)) as
    | { data?: T }
    | ErrorEnvelope
    | undefined;
  if (!response.ok || payload === undefined || !("data" in payload)) {
    const error =
      payload !== undefined && "error" in payload ? payload.error : undefined;
    throw new AppError(
      error?.code ?? "INT_NETWORK",
      error?.message ?? "The request failed — check your connection.",
      response.status,
    );
  }
  return payload.data as T;
}

export interface StudentNoteView {
  id: string;
  body: string;
  isPinned: boolean;
  createdAt: string;
  authorName: string | null;
}

export function useStudentNotes(studentId: string | undefined, online: boolean) {
  return useQuery({
    queryKey: studentKeys.notes(studentId ?? "unknown"),
    queryFn: () =>
      fetchData<StudentNoteView[]>(`/api/v1/students/${studentId}/notes`),
    enabled: studentId !== undefined && online,
  });
}

export interface StudentDocumentView {
  id: string;
  kind: string;
  title: string;
  createdAt: string;
  originalName: string | null;
}

export function useStudentDocuments(
  studentId: string | undefined,
  online: boolean,
) {
  return useQuery({
    queryKey: studentKeys.documents(studentId ?? "unknown"),
    queryFn: () =>
      fetchData<StudentDocumentView[]>(`/api/v1/students/${studentId}/documents`),
    enabled: studentId !== undefined && online,
  });
}

export interface StudentPiiView {
  bFormCnic: string | null;
  guardians: { id: string; cnic: string | null }[];
  phones: { id: string; phone: string | null }[];
}

/** On-demand reveal (never prefetched; every call is server-audited). */
export function fetchStudentPii(studentId: string): Promise<StudentPiiView> {
  return fetchData<StudentPiiView>(`/api/v1/students/${studentId}/pii`);
}
