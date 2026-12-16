import type { Prisma } from "@prisma/client";

import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  isStudentEnrolledInSubject,
  percentBp,
  rankStandardCompetition,
  resolveGradeBand,
  validateGradeBands,
  type GradeBand,
  type RankableEntry,
} from "@/lib/marks";
import { hasPermission } from "@/lib/permissions";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit/write-audit";
import { emitEvent } from "@/server/services/notifications/outbox";
import { allocateRowVersion, syncUpdateStamp } from "@/server/services/sync/stamp";
import {
  publishResultsSchema,
  type PublishResultsInput,
} from "@/features/marks/schemas";

/**
 * `publishResults` (08 §6.4, 03 §10.2 — SA, `marks:approve`, admin): the
 * deterministic grading/rank/report-card engine.
 *
 * - **Completeness first**: every enrolled-in-subject student of every test
 *   must have an entry or an explicit absent (`MRK_INCOMPLETE_ENTRY`, details
 *   list the gaps) — ranks over a half-entered cohort are misinformation.
 * - **Aggregates**: per student, `total_obtained / total_maximum` over the
 *   session's tests for subjects the student takes (absent = 0 obtained
 *   against FULL max; unenrolled subjects excluded from both sides — 08
 *   §6.3). Percent in basis points, HALF-UP.
 * - **Grades** resolve through the session's scheme and freeze into the
 *   snapshot — later scheme edits affect future publishes only (08 §5.2).
 * - **Ranks** (computed ONLY here): standard competition ranking "1224" on
 *   `percent_bp`; `rank_in_section` within (class, section, batch) is the
 *   stored column; class-wide rank (across sections, same batch) plus both
 *   cohort sizes freeze inside `snapshot`. Per-subject section ranks (absent
 *   → NULL, below all present) freeze per line.
 * - **Republish = audited overwrite** (08 §6.4/§6.6): report_cards rows are
 *   updated in place (ids stable), the prior snapshot survives in
 *   `audit_logs.before`, and the whole cohort recomputes — a correction
 *   moves other students' ranks.
 * - Everything in ONE transaction with the session status flip
 *   (`published` + `published_by`/`published_at`, stamped — `test_sessions`
 *   is a synced table) and the `marks.result.published` outbox event.
 *
 * `report_cards` is Category O (no sync columns) — plain writes, no stamps.
 */

/* -------------------------------------------------------------------------- *
 * Result shapes
 * -------------------------------------------------------------------------- */

export interface PublishResultsOutcome {
  testSessionId: string;
  studentCount: number;
  republished: boolean;
  publishedAt: string;
}

interface TestRow {
  id: string;
  subjectId: string;
  subjectName: string;
  classId: string;
  sectionId: string | null;
  batchId: string;
  testDate: Date;
  totalMarks: number;
  passingMarks: number | null;
}

interface CohortMember {
  studentId: string;
  studentName: string;
  enrollmentId: string;
  classId: string;
  sectionId: string;
  batchId: string;
  /** Live elective choices; empty set = takes all subjects (lib/marks rule). */
  chosenSubjectIds: Set<string>;
}

/** Type alias on purpose: implicit index signature ⇒ JSON-assignable. */
type SubjectLine = {
  testId: string;
  subjectId: string;
  subjectName: string;
  testDate: string;
  totalMarks: number;
  passingMarks: number | null;
  obtainedMarks: number | null;
  isAbsent: boolean;
  percentBp: number | null;
  grade: string | null;
  sectionRank: number | null;
  sectionCohort: number;
};

/* -------------------------------------------------------------------------- *
 * Cohort derivation
 * -------------------------------------------------------------------------- */

/** Active enrollments of a test's (class, section?, batch) at publish time. */
async function loadCohort(
  tx: TenantTransaction,
  tests: readonly TestRow[],
): Promise<Map<string, CohortMember>> {
  const members = new Map<string, CohortMember>();
  const groups = new Map<
    string,
    { classId: string; sectionId: string | null; batchId: string }
  >();
  for (const test of tests) {
    groups.set(`${test.classId}:${test.sectionId ?? "*"}:${test.batchId}`, {
      classId: test.classId,
      sectionId: test.sectionId,
      batchId: test.batchId,
    });
  }
  for (const group of groups.values()) {
    const enrollments = await tx.enrollment.findMany({
      where: {
        classId: group.classId,
        batchId: group.batchId,
        status: "active",
        ...(group.sectionId === null ? {} : { sectionId: group.sectionId }),
      },
      select: {
        id: true,
        studentId: true,
        sectionId: true,
        classId: true,
        batchId: true,
        student: { select: { fullName: true } },
        studentSubjects: { select: { subjectId: true } },
      },
    });
    for (const enrollment of enrollments) {
      if (members.has(enrollment.studentId)) continue;
      members.set(enrollment.studentId, {
        studentId: enrollment.studentId,
        studentName: enrollment.student.fullName,
        enrollmentId: enrollment.id,
        classId: enrollment.classId,
        sectionId: enrollment.sectionId,
        batchId: enrollment.batchId,
        chosenSubjectIds: new Set(
          enrollment.studentSubjects.map((row) => row.subjectId),
        ),
      });
    }
  }
  return members;
}

/** Students of the cohort who take this test's subject, in its group. */
function testRoster(
  test: TestRow,
  cohort: ReadonlyMap<string, CohortMember>,
): CohortMember[] {
  return [...cohort.values()].filter(
    (member) =>
      member.classId === test.classId &&
      member.batchId === test.batchId &&
      (test.sectionId === null || member.sectionId === test.sectionId) &&
      isStudentEnrolledInSubject(member.chosenSubjectIds, test.subjectId),
  );
}

/* -------------------------------------------------------------------------- *
 * publishResults
 * -------------------------------------------------------------------------- */

export async function publishResults(
  ctx: TenantContext,
  rawInput: PublishResultsInput,
): Promise<PublishResultsOutcome> {
  if (!hasPermission(ctx.role, "marks:approve")) {
    throw forbiddenError(
      "Publishing results requires the 'marks:approve' permission.",
    );
  }
  const input = publishResultsSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const session = await tx.testSession.findFirst({
      where: { id: input.testSessionId },
      select: {
        id: true,
        name: true,
        sessionType: true,
        status: true,
        startDate: true,
        endDate: true,
        publishedAt: true,
        gradingScheme: {
          select: {
            id: true,
            name: true,
            bands: {
              select: {
                minPercentBp: true,
                maxPercentBp: true,
                grade: true,
                remarks: true,
              },
              orderBy: { minPercentBp: "asc" },
            },
          },
        },
      },
    });
    if (session === null) {
      throw notFoundError("MRK_SESSION_NOT_FOUND", "This session does not exist.");
    }
    const bands: GradeBand[] = session.gradingScheme.bands;
    const bandIssues = validateGradeBands(bands);
    if (bandIssues.length > 0) {
      throw new AppError(
        "TST_GRADE_BANDS_INVALID",
        "The session's grading scheme bands are invalid.",
        422,
        { details: { issues: bandIssues } },
      );
    }

    const tests: TestRow[] = (
      await tx.test.findMany({
        where: { testSessionId: session.id },
        select: {
          id: true,
          subjectId: true,
          classId: true,
          sectionId: true,
          batchId: true,
          testDate: true,
          totalMarks: true,
          passingMarks: true,
          subject: { select: { name: true } },
        },
        orderBy: { testDate: "asc" },
      })
    ).map((row) => ({
      id: row.id,
      subjectId: row.subjectId,
      subjectName: row.subject.name,
      classId: row.classId,
      sectionId: row.sectionId,
      batchId: row.batchId,
      testDate: row.testDate,
      totalMarks: row.totalMarks,
      passingMarks: row.passingMarks,
    }));
    if (tests.length === 0) {
      throw new AppError(
        "MRK_INCOMPLETE_ENTRY",
        "This session has no tests to publish.",
        409,
      );
    }

    const cohort = await loadCohort(tx, tests);
    if (cohort.size === 0) {
      throw new AppError(
        "MRK_INCOMPLETE_ENTRY",
        "No enrolled students found for this session's tests.",
        409,
      );
    }

    // ---- entries keyed (testId → studentId → entry) -------------------------
    const entries = await tx.markEntry.findMany({
      where: { testSessionId: session.id },
      select: {
        testId: true,
        studentId: true,
        subjectId: true,
        obtainedMarks: true,
        isAbsent: true,
      },
    });
    const entryByTestStudent = new Map<
      string,
      { obtainedMarks: number | null; isAbsent: boolean }
    >();
    for (const entry of entries) {
      entryByTestStudent.set(`${entry.testId}:${entry.studentId}`, {
        obtainedMarks: entry.obtainedMarks,
        isAbsent: entry.isAbsent,
      });
    }

    // ---- completeness (MRK_INCOMPLETE_ENTRY, details list gaps) --------------
    const gaps: {
      testId: string;
      subjectName: string;
      studentId: string;
      studentName: string;
    }[] = [];
    for (const test of tests) {
      for (const member of testRoster(test, cohort)) {
        if (!entryByTestStudent.has(`${test.id}:${member.studentId}`)) {
          gaps.push({
            testId: test.id,
            subjectName: test.subjectName,
            studentId: member.studentId,
            studentName: member.studentName,
          });
        }
      }
    }
    if (gaps.length > 0) {
      throw new AppError(
        "MRK_INCOMPLETE_ENTRY",
        `${gaps.length} student/test cell(s) have no entry — enter marks or ` +
          "mark absent before publishing.",
        409,
        { details: { gaps: gaps.slice(0, 100), total: gaps.length } },
      );
    }

    // ---- per-subject lines + per-test section ranks --------------------------
    const linesByStudent = new Map<string, SubjectLine[]>();
    for (const test of tests) {
      const roster = testRoster(test, cohort);
      const rankables: RankableEntry<string>[] = roster.map((member) => {
        const entry = entryByTestStudent.get(`${test.id}:${member.studentId}`);
        return {
          key: member.studentId,
          scoreBp: entry?.obtainedMarks ?? 0,
          eligible: entry !== undefined && !entry.isAbsent,
        };
      });
      const subjectRanks = rankStandardCompetition(rankables);
      const presentCount = rankables.filter((r) => r.eligible).length;
      for (const member of roster) {
        const entry = entryByTestStudent.get(`${test.id}:${member.studentId}`);
        if (entry === undefined) continue; // unreachable post-completeness
        const lineBp = entry.isAbsent
          ? null
          : percentBp(entry.obtainedMarks ?? 0, test.totalMarks);
        const line: SubjectLine = {
          testId: test.id,
          subjectId: test.subjectId,
          subjectName: test.subjectName,
          testDate: test.testDate.toISOString().slice(0, 10),
          totalMarks: test.totalMarks,
          passingMarks: test.passingMarks,
          obtainedMarks: entry.obtainedMarks,
          isAbsent: entry.isAbsent,
          percentBp: lineBp,
          grade:
            lineBp === null ? null : (resolveGradeBand(bands, lineBp)?.grade ?? null),
          sectionRank: subjectRanks.get(member.studentId) ?? null,
          sectionCohort: presentCount,
        };
        const lines = linesByStudent.get(member.studentId) ?? [];
        lines.push(line);
        linesByStudent.set(member.studentId, lines);
      }
    }

    // ---- session aggregates + overall ranks ----------------------------------
    interface Aggregate {
      member: CohortMember;
      totalObtained: number;
      totalMaximum: number;
      percentBp: number;
      grade: string;
    }
    const aggregates: Aggregate[] = [];
    for (const member of cohort.values()) {
      const lines = linesByStudent.get(member.studentId) ?? [];
      if (lines.length === 0) continue; // takes none of the session's subjects
      const totalObtained = lines.reduce(
        (sum, line) => sum + (line.obtainedMarks ?? 0),
        0,
      );
      const totalMaximum = lines.reduce((sum, line) => sum + line.totalMarks, 0);
      const bp = percentBp(totalObtained, totalMaximum);
      if (bp === null) continue;
      const band = resolveGradeBand(bands, bp);
      aggregates.push({
        member,
        totalObtained,
        totalMaximum,
        percentBp: bp,
        grade: band?.grade ?? "—",
      });
    }

    const bySection = new Map<string, Aggregate[]>();
    const byClass = new Map<string, Aggregate[]>();
    for (const aggregate of aggregates) {
      const sectionKey = `${aggregate.member.classId}:${aggregate.member.sectionId}:${aggregate.member.batchId}`;
      const classKey = `${aggregate.member.classId}:${aggregate.member.batchId}`;
      bySection.set(sectionKey, [...(bySection.get(sectionKey) ?? []), aggregate]);
      byClass.set(classKey, [...(byClass.get(classKey) ?? []), aggregate]);
    }
    const sectionRank = new Map<string, number | null>();
    const sectionCohortSize = new Map<string, number>();
    for (const group of bySection.values()) {
      const ranks = rankStandardCompetition(
        group.map((aggregate) => ({
          key: aggregate.member.studentId,
          scoreBp: aggregate.percentBp,
          eligible: true,
        })),
      );
      for (const [studentId, rank] of ranks) sectionRank.set(studentId, rank);
      for (const aggregate of group) {
        sectionCohortSize.set(aggregate.member.studentId, group.length);
      }
    }
    const classRank = new Map<string, number | null>();
    const classCohortSize = new Map<string, number>();
    for (const group of byClass.values()) {
      const ranks = rankStandardCompetition(
        group.map((aggregate) => ({
          key: aggregate.member.studentId,
          scoreBp: aggregate.percentBp,
          eligible: true,
        })),
      );
      for (const [studentId, rank] of ranks) classRank.set(studentId, rank);
      for (const aggregate of group) {
        classCohortSize.set(aggregate.member.studentId, group.length);
      }
    }

    // ---- write report cards (upsert on the session+student unique) ----------
    const republished = session.publishedAt !== null;
    const publishedAt = new Date();
    const existingCards = await tx.reportCard.findMany({
      where: { testSessionId: session.id },
      select: { id: true, studentId: true, snapshot: true, remarks: true },
    });
    const cardByStudent = new Map(
      existingCards.map((card) => [card.studentId, card]),
    );

    for (const aggregate of aggregates) {
      const member = aggregate.member;
      const snapshot = {
        session: {
          id: session.id,
          name: session.name,
          type: session.sessionType,
          startDate: session.startDate.toISOString().slice(0, 10),
          endDate: session.endDate.toISOString().slice(0, 10),
        },
        scheme: {
          id: session.gradingScheme.id,
          name: session.gradingScheme.name,
          bands: bands.map((band) => ({
            minPercentBp: band.minPercentBp,
            maxPercentBp: band.maxPercentBp,
            grade: band.grade,
          })),
        },
        subjects: linesByStudent.get(member.studentId) ?? [],
        totals: {
          obtained: aggregate.totalObtained,
          maximum: aggregate.totalMaximum,
          percentBp: aggregate.percentBp,
          grade: aggregate.grade,
        },
        ranks: {
          section: {
            rank: sectionRank.get(member.studentId) ?? null,
            cohort: sectionCohortSize.get(member.studentId) ?? 0,
          },
          class: {
            rank: classRank.get(member.studentId) ?? null,
            cohort: classCohortSize.get(member.studentId) ?? 0,
          },
        },
        publishedAt: publishedAt.toISOString(),
        publishedBy: ctx.userId,
      } satisfies Prisma.InputJsonValue;

      const existing = cardByStudent.get(member.studentId);
      if (existing === undefined) {
        await tx.reportCard.create({
          data: {
            id: newId(),
            instituteId: ctx.instituteId,
            testSessionId: session.id,
            studentId: member.studentId,
            enrollmentId: member.enrollmentId,
            totalObtained: aggregate.totalObtained,
            totalMaximum: aggregate.totalMaximum,
            percentBp: aggregate.percentBp,
            grade: aggregate.grade,
            rankInSection: sectionRank.get(member.studentId) ?? null,
            snapshot,
            publishedAt,
            createdBy: ctx.userId,
            updatedBy: ctx.userId,
          },
        });
      } else {
        // Republish: audited overwrite — the PRIOR snapshot survives in
        // audit_logs.before (08 §6.4/§6.6); the row id stays stable.
        await writeAudit(tx, ctx, {
          action: "marks.report_card.republished",
          entityType: "report_card",
          entityId: existing.id,
          before: { snapshot: existing.snapshot as Prisma.InputJsonValue },
          after: { snapshot },
        });
        await tx.reportCard.update({
          where: { id: existing.id },
          data: {
            enrollmentId: member.enrollmentId,
            totalObtained: aggregate.totalObtained,
            totalMaximum: aggregate.totalMaximum,
            percentBp: aggregate.percentBp,
            grade: aggregate.grade,
            rankInSection: sectionRank.get(member.studentId) ?? null,
            snapshot,
            publishedAt,
            updatedBy: ctx.userId,
            version: { increment: 1 },
          },
        });
      }
    }

    // ---- flip the session (synced table — stamped) ---------------------------
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.testSession.update({
      where: { id: session.id },
      data: {
        status: "published",
        publishedBy: ctx.userId,
        publishedAt,
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "marks.results.published",
      entityType: "test_session",
      entityId: session.id,
      after: {
        student_count: aggregates.length,
        test_count: tests.length,
        republished,
        published_at: publishedAt.toISOString(),
      },
    });

    // 08 §8 / 09 §3.1: teacher in-app now; guardian SMS deferred until the
    // provider lands (per-session toggle will ride the same event).
    await emitEvent(tx, ctx.instituteId, {
      eventType: "marks.result.published",
      entityType: "test_session",
      entityId: session.id,
      payload: {
        testSessionId: session.id,
        sessionName: session.name,
        studentCount: aggregates.length,
        republished,
      },
      dedupeKey: `marks.result.published:${session.id}:${publishedAt.toISOString()}`,
    });

    return {
      testSessionId: session.id,
      studentCount: aggregates.length,
      republished,
      publishedAt: publishedAt.toISOString(),
    };
  });
}
