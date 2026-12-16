"use client";

import * as React from "react";

import { isEnrollmentActiveOn, type AttendanceSheetType } from "@/lib/attendance";
import { addDaysCivil, monthRange, todayInZone, type CivilDate } from "@/lib/dates";
import type { Role } from "@/lib/permissions";
import type { MirrorRow, OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { getOfflineSession } from "@/offline/session-cache";
import { useSyncContext } from "@/offline/use-sync";
import {
  deriveRoster,
  recordedBySubject,
  textOf,
  type RecordedEntry,
  type RosterMember,
} from "@/features/attendance/register-core";

/**
 * Attendance read hooks (06 §6.1): every offline read is a Dexie
 * `liveQuery` over the mirror — components never import `src/offline/db.ts`
 * directly; the index choices live here.
 */

/* -------------------------------------------------------------------------- *
 * Scope + settings
 * -------------------------------------------------------------------------- */

export interface AttendanceScope {
  db: OfflineDb;
  role: Role;
  userId: string;
}

/** The sync scope + offline session role (Class-B client guard, 06 §2.1). */
export function useAttendanceScope(): AttendanceScope | undefined {
  const ctx = useSyncContext();
  const session = useLiveData(
    () => (ctx === null ? undefined : getOfflineSession(ctx.db)),
    [ctx?.db.name],
  );
  if (ctx === null || session === undefined) return undefined;
  return { db: ctx.db, role: session.role, userId: session.userId };
}

export interface AttendanceSettings {
  timeZone: string;
  backdateLimitDays: number;
}

const DEFAULT_SETTINGS: AttendanceSettings = {
  timeZone: "Asia/Karachi",
  backdateLimitDays: 3,
};

export function useAttendanceSettings(
  db: OfflineDb | undefined,
): AttendanceSettings {
  const row = useLiveData(
    () => (db === undefined ? undefined : db.institute_settings.toCollection().first()),
    [db?.name],
  );
  if (row === undefined) return DEFAULT_SETTINGS;
  return {
    timeZone:
      typeof row["timezone"] === "string" ? row["timezone"] : DEFAULT_SETTINGS.timeZone,
    backdateLimitDays:
      typeof row["attendance_backdate_limit_days"] === "number"
        ? row["attendance_backdate_limit_days"]
        : DEFAULT_SETTINGS.backdateLimitDays,
  };
}

/* -------------------------------------------------------------------------- *
 * Markable groups (class-section-batch triples)
 * -------------------------------------------------------------------------- */

export interface MarkableGroup {
  key: string; // `${classId}:${sectionId}:${batchId}` — the URL value
  classId: string;
  sectionId: string;
  batchId: string;
  label: string;
}

export function groupKey(classId: string, sectionId: string, batchId: string): string {
  return `${classId}:${sectionId}:${batchId}`;
}

export function parseGroupKey(key: string | undefined): {
  classId: string;
  sectionId: string;
  batchId: string;
} | null {
  if (key === undefined) return null;
  const [classId, sectionId, batchId] = key.split(":");
  if (!classId || !sectionId || !batchId) return null;
  return { classId, sectionId, batchId };
}

function labelFor(
  classes: Map<string, MirrorRow>,
  sections: Map<string, MirrorRow>,
  batches: Map<string, MirrorRow>,
  triple: { classId: string; sectionId: string; batchId: string },
): string {
  const cls = textOf(classes.get(triple.classId)?.["name"], "?");
  const section = textOf(sections.get(triple.sectionId)?.["name"], "?");
  const batch = textOf(batches.get(triple.batchId)?.["name"], "?");
  return `${cls} – ${section} · ${batch}`;
}

/**
 * The section picker's option list: teachers see ONLY their assigned groups
 * (`teacher_assignments`, ADR-5 "(own)"); admin/receptionist see every
 * group that has enrollments. Sorted by class level, then label.
 */
export function useMarkableGroups(
  scope: AttendanceScope | undefined,
): MarkableGroup[] | undefined {
  return useLiveData(async () => {
    if (scope === undefined) return undefined;
    const { db, role, userId } = scope;

    const [classes, sections, batches] = await Promise.all([
      db.classes.toArray(),
      db.sections.toArray(),
      db.batches.toArray(),
    ]);
    const classMap = new Map(classes.map((row) => [row.id, row]));
    const sectionMap = new Map(sections.map((row) => [row.id, row]));
    const batchMap = new Map(batches.map((row) => [row.id, row]));

    const triples = new Map<
      string,
      { classId: string; sectionId: string; batchId: string }
    >();

    if (role === "teacher") {
      const teacher = await db.teachers
        .filter((row) => row["user_id"] === userId)
        .first();
      if (teacher !== undefined) {
        const assignments = await db.teacher_assignments
          .where("teacher_id")
          .equals(teacher.id)
          .toArray();
        for (const assignment of assignments) {
          const classId = assignment["class_id"];
          const sectionId = assignment["section_id"];
          const batchId = assignment["batch_id"];
          if (
            typeof classId === "string" &&
            typeof sectionId === "string" &&
            typeof batchId === "string"
          ) {
            triples.set(groupKey(classId, sectionId, batchId), {
              classId,
              sectionId,
              batchId,
            });
          }
        }
      }
    } else {
      const enrollments = await db.enrollments.toArray();
      for (const enrollment of enrollments) {
        const classId = enrollment["class_id"];
        const sectionId = enrollment["section_id"];
        const batchId = enrollment["batch_id"];
        if (
          typeof classId === "string" &&
          typeof sectionId === "string" &&
          typeof batchId === "string"
        ) {
          triples.set(groupKey(classId, sectionId, batchId), {
            classId,
            sectionId,
            batchId,
          });
        }
      }
    }

    const groups: MarkableGroup[] = [...triples.values()]
      .filter(
        (triple) =>
          classMap.has(triple.classId) &&
          sectionMap.has(triple.sectionId) &&
          batchMap.has(triple.batchId),
      )
      .map((triple) => ({
        key: groupKey(triple.classId, triple.sectionId, triple.batchId),
        ...triple,
        label: labelFor(classMap, sectionMap, batchMap, triple),
      }));

    return groups.sort((a, b) => {
      const levelA = Number(classMap.get(a.classId)?.["level_order"] ?? 0);
      const levelB = Number(classMap.get(b.classId)?.["level_order"] ?? 0);
      if (levelA !== levelB) return levelA - levelB;
      return a.label.localeCompare(b.label);
    });
  }, [scope?.db.name, scope?.role, scope?.userId]);
}

/* -------------------------------------------------------------------------- *
 * Sheets + entries + rosters
 * -------------------------------------------------------------------------- */

export interface SheetWithEntries {
  /** `null` = no sheet exists yet for this key (everyone-present default). */
  sheet: MirrorRow | null;
  entries: MirrorRow[];
  recorded: Map<string, RecordedEntry>;
}

async function loadSheetWithEntries(
  db: OfflineDb,
  sheetType: AttendanceSheetType,
  triple: { classId: string; sectionId: string; batchId: string } | null,
  date: CivilDate,
): Promise<SheetWithEntries> {
  const sheet =
    sheetType === "student"
      ? triple === null
        ? undefined
        : await db.attendance_sheets
            .where("[class_id+section_id+batch_id+attendance_date]")
            .equals([triple.classId, triple.sectionId, triple.batchId, date])
            .filter((row) => row["sheet_type"] === "student")
            .first()
      : await db.attendance_sheets
          .where("[sheet_type+attendance_date]")
          .equals(["teacher", date])
          .first();
  if (sheet === undefined) {
    return { sheet: null, entries: [], recorded: new Map() };
  }
  const entries = await db.attendance_entries
    .where("sheet_id")
    .equals(sheet.id)
    .toArray();
  return { sheet, entries, recorded: recordedBySubject(entries) };
}

/** The register's sheet lookup by natural key (undefined while loading). */
export function useSheetWithEntries(
  db: OfflineDb | undefined,
  sheetType: AttendanceSheetType,
  triple: { classId: string; sectionId: string; batchId: string } | null,
  date: CivilDate,
): SheetWithEntries | undefined {
  return useLiveData(
    () =>
      db === undefined || (sheetType === "student" && triple === null)
        ? undefined
        : loadSheetWithEntries(db, sheetType, triple, date),
    [db?.name, sheetType, triple?.classId, triple?.sectionId, triple?.batchId, date],
  );
}

/** Yesterday's recorded exceptions (the "copy yesterday" bulk action). */
export function useYesterdayRecorded(
  db: OfflineDb | undefined,
  sheetType: AttendanceSheetType,
  triple: { classId: string; sectionId: string; batchId: string } | null,
  date: CivilDate,
): Map<string, RecordedEntry> | undefined {
  const yesterday = addDaysCivil(date, -1);
  const data = useSheetWithEntries(db, sheetType, triple, yesterday);
  return data?.recorded;
}

/** Date-sensitive student roster for one group (07 §5.7). */
export function useStudentRoster(
  db: OfflineDb | undefined,
  triple: { classId: string; sectionId: string; batchId: string } | null,
  date: CivilDate,
): RosterMember[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || triple === null) return undefined;
    const enrollments = await db.enrollments
      .where("[class_id+section_id+batch_id]")
      .equals([triple.classId, triple.sectionId, triple.batchId])
      .toArray();
    const studentIds = [
      ...new Set(
        enrollments.flatMap((row) =>
          typeof row["student_id"] === "string" ? [row["student_id"]] : [],
        ),
      ),
    ];
    const students = await db.students.bulkGet(studentIds);
    const studentsById = new Map<string, MirrorRow>();
    for (const student of students) {
      if (student !== undefined) studentsById.set(student.id, student);
    }
    return deriveRoster(enrollments, studentsById, date);
  }, [db?.name, triple?.classId, triple?.sectionId, triple?.batchId, date]);
}

/** Active teachers as the staff-register roster. */
export function useTeacherRoster(
  db: OfflineDb | undefined,
): RosterMember[] | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const teachers = await db.teachers
      .where("employment_status")
      .equals("active")
      .toArray();
    return teachers
      .filter((row) => row["deleted_at"] == null)
      .map((row) => ({
        subjectId: row.id,
        name: textOf(row["full_name"], "Unknown"),
        rollNo: null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}

/* -------------------------------------------------------------------------- *
 * Month views (summary calendar + per-student statement)
 * -------------------------------------------------------------------------- */

export interface DaySummary {
  date: CivilDate;
  sheetId: string;
  absent: number;
  late: number;
  leave: number;
  halfDay: number;
}

/** One month of sheets for a group, with per-day exception counts. */
export function useMonthSummary(
  db: OfflineDb | undefined,
  triple: { classId: string; sectionId: string; batchId: string } | null,
  monthOf: CivilDate,
): DaySummary[] | undefined {
  const { start, end } = monthRange(monthOf);
  return useLiveData(async () => {
    if (db === undefined || triple === null) return undefined;
    const sheets = await db.attendance_sheets
      .where("[class_id+section_id+batch_id+attendance_date]")
      .between(
        [triple.classId, triple.sectionId, triple.batchId, start],
        [triple.classId, triple.sectionId, triple.batchId, end],
        true,
        true,
      )
      .filter((row) => row["sheet_type"] === "student")
      .toArray();
    const summaries: DaySummary[] = [];
    for (const sheet of sheets) {
      const entries = await db.attendance_entries
        .where("sheet_id")
        .equals(sheet.id)
        .toArray();
      const count = (status: string) =>
        entries.filter((entry) => entry["status"] === status).length;
      summaries.push({
        date: sheet["attendance_date"] as CivilDate,
        sheetId: sheet.id,
        absent: count("absent"),
        late: count("late"),
        leave: count("leave"),
        halfDay: count("half_day"),
      });
    }
    return summaries.sort((a, b) => a.date.localeCompare(b.date));
  }, [db?.name, triple?.classId, triple?.sectionId, triple?.batchId, start, end]);
}

export interface StudentDayRecord {
  date: CivilDate;
  status: string;
  remarks: string | null;
}

/**
 * A student's month statement: their enrollment group's sheets overlaid with
 * their entries — default present on sheet days, no data on unmarked days
 * (07 §5.7 "no sheet ⇒ no data"). ≤ 31 single-index lookups.
 */
export function useStudentMonthRecords(
  db: OfflineDb | undefined,
  studentId: string | undefined,
  monthOf: CivilDate,
): StudentDayRecord[] | undefined {
  const { start, end } = monthRange(monthOf);
  return useLiveData(async () => {
    if (db === undefined || studentId === undefined) return undefined;
    const enrollments = await db.enrollments
      .where("student_id")
      .equals(studentId)
      .toArray();
    const records: StudentDayRecord[] = [];
    const seenDates = new Set<string>();
    for (const enrollment of enrollments) {
      const classId = enrollment["class_id"];
      const sectionId = enrollment["section_id"];
      const batchId = enrollment["batch_id"];
      if (
        typeof classId !== "string" ||
        typeof sectionId !== "string" ||
        typeof batchId !== "string"
      ) {
        continue;
      }
      const sheets = await db.attendance_sheets
        .where("[class_id+section_id+batch_id+attendance_date]")
        .between([classId, sectionId, batchId, start], [classId, sectionId, batchId, end], true, true)
        .filter((row) => row["sheet_type"] === "student")
        .toArray();
      for (const sheet of sheets) {
        const date = sheet["attendance_date"] as CivilDate;
        if (seenDates.has(date)) continue;
        // Only days the student was actually on the roster count (07 §5.7).
        if (
          !isEnrollmentActiveOn(
            {
              status: textOf(enrollment["status"]),
              enrolled_on: textOf(enrollment["enrolled_on"]),
              ended_on:
                typeof enrollment["ended_on"] === "string"
                  ? enrollment["ended_on"]
                  : null,
            },
            date,
          )
        ) {
          continue;
        }
        seenDates.add(date);
        const entry = await db.attendance_entries
          .where("[sheet_id+student_id]")
          .equals([sheet.id, studentId])
          .first();
        records.push({
          date,
          status: entry === undefined ? "present" : textOf(entry["status"], "present"),
          remarks:
            entry === undefined ? null : ((entry["remarks"] ?? null) as string | null),
        });
      }
    }
    return records.sort((a, b) => a.date.localeCompare(b.date));
  }, [db?.name, studentId, start, end]);
}

/** Students option list for pickers (summary page statement). */
export function useStudentOptions(
  db: OfflineDb | undefined,
): { value: string; label: string; keywords: string[] }[] | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const students = await db.students.where("status").equals("active").toArray();
    return students
      .filter((row) => row["deleted_at"] == null)
      .map((row) => ({
        value: row.id,
        label: textOf(row["full_name"], "Unknown"),
        keywords:
          typeof row["admission_no"] === "string" ? [row["admission_no"]] : [],
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [db?.name]);
}

/* -------------------------------------------------------------------------- *
 * Misc
 * -------------------------------------------------------------------------- */

/** Stable "today" per mount (avoids midnight tearing between hooks). */
export function useToday(timeZone: string): CivilDate {
  const [today] = React.useState(() => todayInZone(timeZone));
  return today;
}
