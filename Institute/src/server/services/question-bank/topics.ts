import "server-only";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import {
  assertSubjectInScope,
  requireQuestionBankPermission,
  resolveSubjectScope,
} from "@/server/services/question-bank/scope";

import {
  TopicIdInputSchema,
  TopicInputSchema,
  UpdateTopicInputSchema,
  type TopicIdInput,
  type TopicInput,
  type UpdateTopicInput,
} from "@/features/question-bank/schemas";

/**
 * Topics CRUD (08 §4.1): the subject(+class)-scoped taxonomy the bank,
 * blueprints and AI prompts hang off. Category O — plain online writes, no
 * sync stamps. Uniqueness is `(subject_id, class_id, name)` among live rows
 * (partial unique index) → `QBK_TOPIC_DUPLICATE`.
 */

async function assertTopicNameFree(
  tx: TenantTransaction,
  subjectId: string,
  classId: string | null,
  name: string,
  excludeId?: string,
): Promise<void> {
  const existing = await tx.topic.findFirst({
    where: {
      subjectId,
      classId,
      name,
      deletedAt: null,
      ...(excludeId !== undefined ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });
  if (existing !== null) {
    throw new AppError(
      "QBK_TOPIC_DUPLICATE",
      "A topic with this name already exists for the subject/class.",
      409,
    );
  }
}

export async function createTopic(
  ctx: TenantContext,
  input: TopicInput,
): Promise<{ topicId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:create");
  const parsed = TopicInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, parsed.subjectId);
    await assertTopicNameFree(tx, parsed.subjectId, parsed.classId, parsed.name);

    const topicId = newId();
    await tx.topic.create({
      data: {
        id: topicId,
        instituteId: ctx.instituteId,
        subjectId: parsed.subjectId,
        classId: parsed.classId,
        name: parsed.name,
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.topic.created",
      entityType: "topic",
      entityId: topicId,
      after: { name: parsed.name, subjectId: parsed.subjectId },
    });
    return { topicId };
  });
}

export async function updateTopic(
  ctx: TenantContext,
  input: UpdateTopicInput,
): Promise<{ topicId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:update");
  const parsed = UpdateTopicInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const topic = await tx.topic.findFirst({
      where: { id: parsed.topicId, deletedAt: null },
      select: { id: true, name: true, subjectId: true, classId: true },
    });
    if (topic === null) {
      throw notFoundError("QBK_TOPIC_NOT_FOUND", "Topic not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, topic.subjectId);
    await assertTopicNameFree(
      tx,
      topic.subjectId,
      topic.classId,
      parsed.name,
      topic.id,
    );

    await tx.topic.updateMany({
      where: { id: parsed.topicId },
      data: { name: parsed.name, updatedBy: ctx.userId },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.topic.updated",
      entityType: "topic",
      entityId: parsed.topicId,
      before: { name: topic.name },
      after: { name: parsed.name },
    });
    return { topicId: parsed.topicId };
  });
}

export async function deleteTopic(
  ctx: TenantContext,
  input: TopicIdInput,
): Promise<{ topicId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:delete");
  const parsed = TopicIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const topic = await tx.topic.findFirst({
      where: { id: parsed.topicId, deletedAt: null },
      select: { id: true, name: true, subjectId: true },
    });
    if (topic === null) {
      throw notFoundError("QBK_TOPIC_NOT_FOUND", "Topic not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, topic.subjectId);

    const inUse = await tx.question.count({
      where: { topicId: parsed.topicId, deletedAt: null },
    });
    if (inUse > 0) {
      throw new AppError(
        "QBK_TOPIC_IN_USE",
        `This topic still has ${inUse} question(s) — move or delete them first.`,
        409,
        { details: { questionCount: inUse } },
      );
    }

    await tx.topic.updateMany({
      where: { id: parsed.topicId },
      data: { deletedAt: new Date(), updatedBy: ctx.userId },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.topic.deleted",
      entityType: "topic",
      entityId: parsed.topicId,
      before: { name: topic.name },
    });
    return { topicId: parsed.topicId };
  });
}
