"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { ComboBox } from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import {
  deleteQuestionAction,
  getQuestionAction,
  listQuestionsAction,
  listTopicsAction,
} from "../actions";
import type { PickerOption } from "../hooks";
import {
  DIFFICULTIES,
  QUESTION_TYPE_LABELS,
  QUESTION_TYPES,
  type DifficultyValue,
  type QuestionDetailDto,
  type QuestionListItemDto,
  type QuestionTypeValue,
} from "../schemas";
import { QuestionFormDialog } from "./question-form-dialog";
import { questionBankKeys } from "./question-bank-screen";

/**
 * Bank browse (08 §4.1): subject → topic → type → difficulty funnel over the
 * Server-Action read (newest 500), with author/edit/delete. Deleting keeps
 * history (soft delete server-side); duplicates come back as NON-BLOCKING
 * warnings on save.
 */

const difficultyVariant: Record<
  DifficultyValue,
  "default" | "secondary" | "destructive"
> = { easy: "secondary", medium: "default", hard: "destructive" };

export function QuestionsTab({
  subjectOptions,
  canCreate,
}: {
  subjectOptions: readonly PickerOption[];
  canCreate: boolean;
}) {
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  const [subjectId, setSubjectId] = React.useState<string | undefined>();
  const [topicId, setTopicId] = React.useState<string | undefined>();
  const [questionType, setQuestionType] = React.useState<
    QuestionTypeValue | undefined
  >();
  const [difficulty, setDifficulty] = React.useState<
    DifficultyValue | undefined
  >();

  const filters = React.useMemo(
    () => ({
      ...(subjectId !== undefined ? { subjectId } : {}),
      ...(topicId !== undefined ? { topicId } : {}),
      ...(questionType !== undefined ? { questionType } : {}),
      ...(difficulty !== undefined ? { difficulty } : {}),
    }),
    [subjectId, topicId, questionType, difficulty],
  );

  const listQuery = useQuery({
    queryKey: questionBankKeys.questions(filters),
    queryFn: async () => {
      const result = await listQuestionsAction(filters);
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
  });

  const topicsQuery = useQuery({
    queryKey: questionBankKeys.topics(subjectId),
    queryFn: async () => {
      const result = await listTopicsAction(
        subjectId !== undefined ? { subjectId } : {},
      );
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
  });

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: questionBankKeys.all });
  };

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<QuestionDetailDto | null>(null);

  const openCreate = (): void => {
    setEditing(null);
    setDialogOpen(true);
  };

  const openEdit = async (row: QuestionListItemDto): Promise<void> => {
    const result = await getQuestionAction({ questionId: row.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    setEditing(result.data);
    setDialogOpen(true);
  };

  const remove = async (row: QuestionListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: "Delete this question?",
      description:
        row.usageCount > 0
          ? `It has appeared on ${row.usageCount} paper(s); existing papers keep their copy.`
          : "It is removed from the bank (papers keep their frozen copies).",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteQuestionAction({ questionId: row.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Question deleted.");
    refresh();
  };

  const rows = listQuery.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-2">
        <ComboBox
          options={subjectOptions}
          value={subjectId}
          onValueChange={(value) => {
            setSubjectId(value);
            setTopicId(undefined);
          }}
          placeholder="All subjects"
          clearable
          className="w-44"
        />
        <ComboBox
          options={(topicsQuery.data ?? []).map((topic) => ({
            value: topic.id,
            label: topic.name,
          }))}
          value={topicId}
          onValueChange={setTopicId}
          placeholder="All topics"
          clearable
          className="w-44"
        />
        <ComboBox
          options={QUESTION_TYPES.map((type) => ({
            value: type,
            label: QUESTION_TYPE_LABELS[type],
          }))}
          value={questionType}
          onValueChange={(value) =>
            setQuestionType(value as QuestionTypeValue | undefined)
          }
          placeholder="All types"
          clearable
          className="w-40"
        />
        <ComboBox
          options={DIFFICULTIES.map((level) => ({ value: level, label: level }))}
          value={difficulty}
          onValueChange={(value) =>
            setDifficulty(value as DifficultyValue | undefined)
          }
          placeholder="All difficulties"
          clearable
          className="w-40"
        />
        {canCreate ? (
          <Button size="sm" className="ml-auto" onClick={openCreate}>
            <PlusIcon data-icon="inline-start" />
            Add question
          </Button>
        ) : null}
      </div>

      {listQuery.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No questions yet"
          description="Author questions manually or draft them with AI — papers assemble from this bank."
        />
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Question</TableHead>
                <TableHead>Topic</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Difficulty</TableHead>
                <TableHead className="text-right">Marks</TableHead>
                <TableHead className="text-right">Used</TableHead>
                <TableHead>Source</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="max-w-md truncate font-medium">
                    {row.stemPreview}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {row.topicName ?? "—"}
                  </TableCell>
                  <TableCell>{QUESTION_TYPE_LABELS[row.questionType]}</TableCell>
                  <TableCell>
                    <Badge variant={difficultyVariant[row.difficulty]}>
                      {row.difficulty}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.defaultMarks}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.usageCount}
                  </TableCell>
                  <TableCell>
                    {row.source === "ai" ? (
                      <Badge variant="outline">AI</Badge>
                    ) : (
                      <span className="text-muted-foreground">manual</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void openEdit(row)}
                    >
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive"
                      onClick={() => void remove(row)}
                    >
                      Delete
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <QuestionFormDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        editing={editing}
        subjectOptions={subjectOptions}
        defaultSubjectId={subjectId}
        onSaved={refresh}
      />
    </div>
  );
}
