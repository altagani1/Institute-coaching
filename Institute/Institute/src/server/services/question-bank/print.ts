import "server-only";

import { AppError, notFoundError } from "@/lib/errors";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import type {
  PaperPdfData,
  PaperPdfQuestion,
  PaperPdfSection,
} from "@/server/pdf/templates/paper";
import { writeAudit } from "@/server/services/audit/write-audit";
import { htmlToPlainText } from "@/server/services/question-bank/sanitize";
import {
  requireQuestionBankPermission,
  resolveSubjectScope,
} from "@/server/services/question-bank/scope";

/**
 * Paper print data assembly (08 §4.3, `GET /api/v1/exports/papers/{id}`):
 * finalized/archived papers only (`QBK_PAPER_NOT_FINALIZED` for drafts —
 * drafts cannot be printed), teacher scope enforced, and EVERY open is
 * audit-logged (`question-bank.paper.printed`, answer-key downloads
 * separately flagged) — traceability, not prevention, is the leakage goal.
 */

const OPTION_LABELS = ["A", "B", "C", "D", "E", "F"] as const;

export async function loadPaperPrintData(
  ctx: TenantContext,
  paperId: string,
  args: { answerKey: boolean },
): Promise<{ data: PaperPdfData; filename: string }> {
  requireQuestionBankPermission(ctx, "question-bank:read");

  return withTenantTransaction(ctx, async (tx) => {
    const paper = await tx.paper.findFirst({
      where: { id: paperId, deletedAt: null },
      select: {
        id: true,
        subjectId: true,
        classId: true,
        title: true,
        status: true,
        totalMarks: true,
        durationMinutes: true,
        updatedBy: true,
        subject: { select: { name: true } },
        paperQuestions: {
          select: {
            sortOrder: true,
            sectionLabel: true,
            marksOverride: true,
            question: {
              select: {
                questionType: true,
                body: true,
                defaultMarks: true,
                correctBoolean: true,
                modelAnswer: true,
                options: {
                  select: { body: true, isCorrect: true, sortOrder: true },
                  orderBy: { sortOrder: "asc" },
                },
              },
            },
          },
          orderBy: { sortOrder: "asc" },
        },
      },
    });
    if (paper === null) {
      throw notFoundError("QBK_PAPER_NOT_FOUND", "Paper not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    if (scope !== null && !scope.has(paper.subjectId)) {
      throw notFoundError("QBK_PAPER_NOT_FOUND", "Paper not found.");
    }
    if (paper.status === "draft") {
      throw new AppError(
        "QBK_PAPER_NOT_FINALIZED",
        "Draft papers cannot be printed — finalize the paper first.",
        409,
      );
    }

    const [settings, klass, finalizer] = await Promise.all([
      tx.instituteSettings.findFirst({
        select: { timezone: true },
      }),
      tx.class.findFirst({
        where: { id: paper.classId },
        select: { name: true },
      }),
      paper.updatedBy === null
        ? Promise.resolve(null)
        : tx.user.findFirst({
            where: { id: paper.updatedBy },
            select: { fullName: true },
          }),
    ]);
    const institute = await tx.institute.findFirst({
      select: { name: true },
    });

    // Group lines by section label preserving sort order.
    const sections: PaperPdfSection[] = [];
    let number = 0;
    for (const line of paper.paperQuestions) {
      number += 1;
      const label = line.sectionLabel ?? "Questions";
      let section = sections.find((s) => s.label === label);
      if (section === undefined) {
        section = { label, questions: [] };
        sections.push(section);
      }
      const q = line.question;
      const options = q.options.map((option, index) => ({
        label: OPTION_LABELS[index] ?? String(index + 1),
        body: htmlToPlainText(option.body),
        isCorrect: option.isCorrect,
      }));
      const answerText =
        q.questionType === "true_false"
          ? q.correctBoolean === null
            ? null
            : q.correctBoolean
              ? "True"
              : "False"
          : q.questionType === "mcq"
            ? options
                .filter((option) => option.isCorrect)
                .map((option) => option.label)
                .join(", ") || null
            : q.modelAnswer === null
              ? null
              : htmlToPlainText(q.modelAnswer);
      const question: PaperPdfQuestion = {
        number,
        body: htmlToPlainText(q.body),
        marks: line.marksOverride ?? q.defaultMarks,
        questionType: q.questionType,
        options,
        answerText,
      };
      section.questions.push(question);
    }

    await writeAudit(tx, ctx, {
      action: "question-bank.paper.printed",
      entityType: "paper",
      entityId: paper.id,
      after: { answerKey: args.answerKey, title: paper.title },
    });

    const data: PaperPdfData = {
      instituteName: institute?.name ?? "Institute",
      timezone: settings?.timezone ?? "Asia/Karachi",
      title: paper.title,
      subjectName: paper.subject.name,
      className: klass?.name ?? "—",
      totalMarks: paper.totalMarks,
      durationMinutes: paper.durationMinutes,
      sections,
      finalizedByName: finalizer?.fullName ?? null,
    };
    const suffix = args.answerKey ? "-answer-key" : "";
    return {
      data,
      filename: `paper-${paper.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}${suffix}`,
    };
  });
}
