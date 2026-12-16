import { forbiddenError } from "@/lib/errors";
import type { TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import type {
  ReportCell,
  ReportColumn,
  ReportSection,
  TabularReport,
} from "@/server/exports/tabular";
import {
  dbDateToCivil,
  groupLabel,
  loadScopeForRole,
  notFound,
  withReportRead,
} from "@/server/services/reports/shared";

/**
 * Assessment report resolvers (08 §7.2 `test-results` / `session-gazette` /
 * `top-students` / `report-cards`). Result sheets read `mark_entries` live;
 * gazette/top-students prefer published `report_cards` rows and fall back to
 * live aggregation when the session is not yet published (rank recomputed
 * per 08 §6.4: dense rank by percent). "Absent = 0 against full max"
 * (08 Open Q5's default) — absentees stay in aggregates.
 *
 * Teacher role: scope re-derived from `teacher_assignments`; a teacher can
 * export only groups they teach.
 */

interface GradingBand {
  minPercentBp: number;
  maxPercentBp: number;
  grade: string;
}

async function loadBands(
  tx: TenantTransaction,
  gradingSchemeId: string,
): Promise<GradingBand[]> {
  return tx.gradingSchemeBand.findMany({
    where: { gradingSchemeId },
    select: { minPercentBp: true, maxPercentBp: true, grade: true },
    orderBy: { minPercentBp: "desc" },
  });
}

function gradeFor(bands: readonly GradingBand[], percentBp: number): string {
  const band = bands.find(
    (candidate) =>
      percentBp >= candidate.minPercentBp &&
      percentBp <= candidate.maxPercentBp,
  );
  return band?.grade ?? "—";
}

/** Basis points with half-up rounding (ADR-7). */
function percentBpOf(obtained: number, maximum: number): number {
  if (maximum <= 0) return 0;
  return Math.round((obtained / maximum) * 10000);
}

function percentLabel(percentBp: number): number {
  return Math.round(percentBp / 10) / 10;
}

/* -------------------------------------------------------------------------- *
 * test-results — one test's mark sheet (live)
 * -------------------------------------------------------------------------- */

export interface TestResultsParams {
  testId: string;
}

export async function resolveTestResults(
  ctx: TenantContext,
  params: TestResultsParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const test = await tx.test.findFirst({
      where: { id: params.testId },
      select: {
        totalMarks: true,
        passingMarks: true,
        testDate: true,
        classId: true,
        sectionId: true,
        batchId: true,
        subject: { select: { name: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
        testSession: {
          select: { name: true, gradingSchemeId: true },
        },
      },
    });
    if (test === null) throw notFound("Test not found.");

    const scope = await loadScopeForRole(tx, ctx);
    if (scope !== null) {
      const covered = scope.groups.some(
        (group) =>
          group.classId === test.classId &&
          (test.sectionId === null || group.sectionId === test.sectionId) &&
          group.batchId === test.batchId,
      );
      if (!covered)
        throw forbiddenError("You are not assigned to this test's group.");
    }

    const [bands, entries] = await Promise.all([
      loadBands(tx, test.testSession.gradingSchemeId),
      tx.markEntry.findMany({
        where: { testId: params.testId },
        select: {
          obtainedMarks: true,
          isAbsent: true,
          remarks: true,
          student: {
            select: {
              fullName: true,
              admissionNo: true,
              enrollments: {
                where: { status: "active", deletedAt: null },
                take: 1,
                select: { rollNo: true },
              },
            },
          },
        },
      }),
    ]);

    const sorted = entries.sort(
      (a, b) => (b.obtainedMarks ?? -1) - (a.obtainedMarks ?? -1),
    );
    let sum = 0;
    let appeared = 0;
    const rows: ReportCell[][] = sorted.map((entry) => {
      const obtained = entry.isAbsent ? null : (entry.obtainedMarks ?? 0);
      if (obtained !== null) {
        sum += obtained;
        appeared += 1;
      }
      const percentBp = percentBpOf(obtained ?? 0, test.totalMarks);
      return [
        entry.student.enrollments[0]?.rollNo ?? "",
        entry.student.admissionNo ?? "—",
        entry.student.fullName,
        entry.isAbsent ? "Absent" : obtained,
        test.totalMarks,
        entry.isAbsent ? null : percentLabel(percentBp),
        entry.isAbsent ? "—" : gradeFor(bands, percentBp),
        test.passingMarks === null
          ? ""
          : entry.isAbsent || (obtained ?? 0) < test.passingMarks
            ? "Fail"
            : "Pass",
        entry.remarks ?? "",
      ];
    });

    return {
      key: "test-results",
      title: `Test result sheet — ${test.subject.name}`,
      subtitle:
        `${test.testSession.name} · ${groupLabel(test.class.name, test.section?.name)} · ` +
        `${dbDateToCivil(test.testDate)} · max ${test.totalMarks}`,
      preamble: [
        { label: "Entries", value: String(entries.length) },
        { label: "Appeared", value: String(appeared) },
        { label: "Absent", value: String(entries.length - appeared) },
        {
          label: "Average",
          value: appeared === 0 ? "—" : (sum / appeared).toFixed(1),
        },
      ],
      sections: [
        {
          columns: [
            { header: "Roll", width: 7 },
            { header: "Adm. No", width: 12 },
            { header: "Student", width: 26 },
            { header: "Obtained", kind: "number" },
            { header: "Max", kind: "number" },
            { header: "%", kind: "number" },
            { header: "Grade", width: 8 },
            { header: "Result", width: 8 },
            { header: "Remarks", width: 20 },
          ],
          rows,
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Session aggregation shared by gazette / top-students / report-cards
 * -------------------------------------------------------------------------- */

interface SessionStudentAggregate {
  studentId: string;
  name: string;
  admissionNo: string;
  rollNo: string;
  group: string;
  classId: string;
  sectionId: string;
  batchId: string;
  /** subjectId → { obtained (0 when absent), max, absent } */
  bySubject: Map<string, { obtained: number; max: number; absent: boolean }>;
  totalObtained: number;
  totalMaximum: number;
  percentBp: number;
  grade: string;
  rank: number | null;
  published: boolean;
}

interface SessionData {
  sessionName: string;
  subjects: { id: string; name: string }[];
  students: SessionStudentAggregate[];
}

async function loadSessionAggregates(
  tx: TenantTransaction,
  ctx: TenantContext,
  sessionId: string,
  filter: { classId?: string | undefined; sectionId?: string | undefined },
): Promise<SessionData> {
  const session = await tx.testSession.findFirst({
    where: { id: sessionId },
    select: { name: true, gradingSchemeId: true },
  });
  if (session === null) throw notFound("Test session not found.");

  const scope = await loadScopeForRole(tx, ctx);

  const [bands, tests] = await Promise.all([
    loadBands(tx, session.gradingSchemeId),
    tx.test.findMany({
      where: {
        testSessionId: sessionId,
        ...(filter.classId !== undefined ? { classId: filter.classId } : {}),
        ...(filter.sectionId !== undefined
          ? { OR: [{ sectionId: filter.sectionId }, { sectionId: null }] }
          : {}),
      },
      select: {
        id: true,
        totalMarks: true,
        classId: true,
        sectionId: true,
        batchId: true,
        subject: { select: { id: true, name: true } },
      },
    }),
  ]);

  const visibleTests =
    scope === null
      ? tests
      : tests.filter((test) =>
          scope.groups.some(
            (group) =>
              group.classId === test.classId &&
              (test.sectionId === null || group.sectionId === test.sectionId) &&
              group.batchId === test.batchId,
          ),
        );
  if (scope !== null && visibleTests.length === 0) {
    throw forbiddenError("You are not assigned to any group in this session.");
  }

  const subjects = new Map<string, string>();
  for (const test of visibleTests)
    subjects.set(test.subject.id, test.subject.name);

  const entries = await tx.markEntry.findMany({
    where: { testId: { in: visibleTests.map((test) => test.id) } },
    select: {
      testId: true,
      subjectId: true,
      obtainedMarks: true,
      isAbsent: true,
      studentId: true,
      student: {
        select: {
          fullName: true,
          admissionNo: true,
          enrollments: {
            where: { deletedAt: null },
            select: {
              status: true,
              rollNo: true,
              classId: true,
              sectionId: true,
              batchId: true,
              class: { select: { name: true } },
              section: { select: { name: true } },
            },
          },
        },
      },
    },
  });

  const maxByTest = new Map(
    visibleTests.map((test) => [test.id, test.totalMarks]),
  );
  const byStudent = new Map<string, SessionStudentAggregate>();
  for (const entry of entries) {
    let aggregate = byStudent.get(entry.studentId);
    if (aggregate === undefined) {
      const enrollment =
        entry.student.enrollments.find((row) => row.status === "active") ??
        entry.student.enrollments[0];
      if (
        filter.sectionId !== undefined &&
        enrollment?.sectionId !== filter.sectionId
      ) {
        continue;
      }
      aggregate = {
        studentId: entry.studentId,
        name: entry.student.fullName,
        admissionNo: entry.student.admissionNo ?? "—",
        rollNo: enrollment?.rollNo ?? "",
        group: groupLabel(enrollment?.class.name, enrollment?.section.name),
        classId: enrollment?.classId ?? "",
        sectionId: enrollment?.sectionId ?? "",
        batchId: enrollment?.batchId ?? "",
        bySubject: new Map(),
        totalObtained: 0,
        totalMaximum: 0,
        percentBp: 0,
        grade: "—",
        rank: null,
        published: false,
      };
      byStudent.set(entry.studentId, aggregate);
    }
    const max = maxByTest.get(entry.testId) ?? 0;
    // Absent = 0 against full max (08 Open Q5 default).
    aggregate.bySubject.set(entry.subjectId, {
      obtained: entry.isAbsent ? 0 : (entry.obtainedMarks ?? 0),
      max,
      absent: entry.isAbsent,
    });
  }

  for (const aggregate of byStudent.values()) {
    for (const subject of aggregate.bySubject.values()) {
      aggregate.totalObtained += subject.obtained;
      aggregate.totalMaximum += subject.max;
    }
    aggregate.percentBp = percentBpOf(
      aggregate.totalObtained,
      aggregate.totalMaximum,
    );
    aggregate.grade = gradeFor(bands, aggregate.percentBp);
  }

  // Published report_cards override totals/grade/rank (the snapshot of
  // record, 08 §6.5); live figures remain the fallback pre-publication.
  const reportCards = await tx.reportCard.findMany({
    where: {
      testSessionId: sessionId,
      studentId: { in: [...byStudent.keys()] },
    },
    select: {
      studentId: true,
      totalObtained: true,
      totalMaximum: true,
      percentBp: true,
      grade: true,
      rankInSection: true,
      publishedAt: true,
    },
  });
  for (const card of reportCards) {
    const aggregate = byStudent.get(card.studentId);
    if (aggregate === undefined) continue;
    aggregate.totalObtained = card.totalObtained;
    aggregate.totalMaximum = card.totalMaximum;
    aggregate.percentBp = card.percentBp;
    aggregate.grade = card.grade;
    aggregate.rank = card.rankInSection;
    aggregate.published = card.publishedAt !== null;
  }

  // Dense rank by percent within a section when no published rank exists.
  const students = [...byStudent.values()].sort(
    (a, b) => b.percentBp - a.percentBp || a.name.localeCompare(b.name),
  );
  const bySection = new Map<string, SessionStudentAggregate[]>();
  for (const student of students) {
    const list = bySection.get(student.sectionId) ?? [];
    list.push(student);
    bySection.set(student.sectionId, list);
  }
  for (const list of bySection.values()) {
    let rank = 0;
    let lastPercent = -1;
    for (const student of list) {
      if (student.percentBp !== lastPercent) {
        rank += 1;
        lastPercent = student.percentBp;
      }
      student.rank ??= rank;
    }
  }

  return {
    sessionName: session.name,
    subjects: [...subjects.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    students,
  };
}

/* -------------------------------------------------------------------------- *
 * session-gazette
 * -------------------------------------------------------------------------- */

export interface SessionGazetteParams {
  sessionId: string;
  classId: string;
  sectionId?: string | undefined;
}

export async function resolveSessionGazette(
  ctx: TenantContext,
  params: SessionGazetteParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const data = await loadSessionAggregates(tx, ctx, params.sessionId, {
      classId: params.classId,
      sectionId: params.sectionId,
    });

    const columns: ReportColumn[] = [
      { header: "Rank", kind: "number", width: 6 },
      { header: "Roll", width: 7 },
      { header: "Student", width: 24 },
      ...data.subjects.map((subject): ReportColumn => ({
        header: subject.name,
        kind: "number",
        width: 9,
      })),
      { header: "Total", kind: "number", width: 8 },
      { header: "Max", kind: "number", width: 8 },
      { header: "%", kind: "number", width: 7 },
      { header: "Grade", width: 7 },
    ];

    const ordered = [...data.students].sort(
      (a, b) =>
        (a.rank ?? 9999) - (b.rank ?? 9999) || b.percentBp - a.percentBp,
    );
    const rows: ReportCell[][] = ordered.map((student) => [
      student.rank,
      student.rollNo,
      student.name,
      ...data.subjects.map((subject): ReportCell => {
        const cell = student.bySubject.get(subject.id);
        if (cell === undefined) return "";
        return cell.absent ? "Ab" : cell.obtained;
      }),
      student.totalObtained,
      student.totalMaximum,
      percentLabel(student.percentBp),
      student.grade,
    ]);

    const anyUnpublished = data.students.some((student) => !student.published);
    return {
      key: "session-gazette",
      title: `Session gazette — ${data.sessionName}`,
      subtitle:
        `${rows.length} student(s)` +
        (params.sectionId === undefined ? "" : " · one section"),
      ...(anyUnpublished
        ? {
            footnote:
              "Includes unpublished live figures — final after results are published.",
          }
        : {}),
      sections: [{ columns, rows }],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * top-students
 * -------------------------------------------------------------------------- */

export interface TopStudentsParams {
  sessionId: string;
  limit: number;
}

export async function resolveTopStudents(
  ctx: TenantContext,
  params: TopStudentsParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const data = await loadSessionAggregates(tx, ctx, params.sessionId, {});
    const top = [...data.students]
      .sort((a, b) => b.percentBp - a.percentBp || a.name.localeCompare(b.name))
      .slice(0, params.limit);

    return {
      key: "top-students",
      title: `Top students — ${data.sessionName}`,
      subtitle: `Top ${top.length} by percentage`,
      sections: [
        {
          columns: [
            { header: "#", kind: "number", width: 5 },
            { header: "Student", width: 26 },
            { header: "Class", width: 12 },
            { header: "Obtained", kind: "number" },
            { header: "Max", kind: "number" },
            { header: "%", kind: "number" },
            { header: "Grade", width: 8 },
            { header: "Section rank", kind: "number" },
          ],
          rows: top.map((student, index) => [
            index + 1,
            student.name,
            student.group,
            student.totalObtained,
            student.totalMaximum,
            percentLabel(student.percentBp),
            student.grade,
            student.rank,
          ]),
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * report-cards — batch PDF, one page per student (capped at one section)
 * -------------------------------------------------------------------------- */

export interface ReportCardsParams {
  sessionId: string;
  classId: string;
  sectionId: string;
}

export async function resolveReportCards(
  ctx: TenantContext,
  params: ReportCardsParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const data = await loadSessionAggregates(tx, ctx, params.sessionId, {
      classId: params.classId,
      sectionId: params.sectionId,
    });

    const ordered = [...data.students].sort((a, b) =>
      a.rollNo.localeCompare(b.rollNo, undefined, { numeric: true }),
    );

    const sections: ReportSection[] = ordered.map((student) => ({
      heading: `${student.name} — ${student.group}`,
      pageBreak: true,
      preamble: [
        { label: "Admission no", value: student.admissionNo },
        { label: "Roll no", value: student.rollNo || "—" },
        { label: "Session", value: data.sessionName },
        {
          label: "Result",
          value:
            `${student.totalObtained} / ${student.totalMaximum} · ` +
            `${percentLabel(student.percentBp)}% · Grade ${student.grade}` +
            (student.rank === null ? "" : ` · Rank ${student.rank}`),
        },
      ],
      columns: [
        { header: "Subject", width: 24 },
        { header: "Obtained", kind: "number" },
        { header: "Max", kind: "number" },
        { header: "%", kind: "number" },
      ],
      rows: data.subjects
        .filter((subject) => student.bySubject.has(subject.id))
        .map((subject): ReportCell[] => {
          const cell = student.bySubject.get(subject.id);
          if (cell === undefined) return [subject.name, null, null, null];
          return [
            subject.name,
            cell.absent ? "Absent" : cell.obtained,
            cell.max,
            cell.absent
              ? null
              : percentLabel(percentBpOf(cell.obtained, cell.max)),
          ];
        }),
      totals: [
        "Total",
        student.totalObtained,
        student.totalMaximum,
        percentLabel(student.percentBp),
      ],
    }));

    return {
      key: "report-cards",
      title: `Report cards — ${data.sessionName}`,
      subtitle: `${ordered.length} student(s)`,
      sections,
    };
  });
}
