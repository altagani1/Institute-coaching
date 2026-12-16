"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";

import {
  getPaperAction,
  listQuestionsAction,
  setPaperQuestionsAction,
} from "../actions";
import {
  QUESTION_TYPE_LABELS,
  type PaperDetailDto,
  type QuestionListItemDto,
} from "../schemas";
import { questionBankKeys } from "./question-bank-screen";

/**
 * Draft-paper builder (08 §4.2): the current line list (with per-line marks
 * override) beside the subject's bank; picks append, saves REPLACE IN FULL
 * (`setPaperQuestions` — order = array order). Only drafts open here; the
 * running total updates live against the shell's target.
 */

interface BuilderLine {
  questionId: string;
  sectionLabel: string | null;
  marksOverride: number | null;
  stemPreview: string;
  questionType: string;
  defaultMarks: number;
}

function linesFromDetail(detail: PaperDetailDto): BuilderLine[] {
  return detail.lines.map((line) => ({
    questionId: line.questionId,
    sectionLabel: line.sectionLabel,
    marksOverride: line.marksOverride,
    stemPreview: line.stemPreview,
    questionType: line.questionType,
    defaultMarks: line.defaultMarks,
  }));
}

export function PaperBuilderSheet({
  paperId,
  onOpenChange,
  onSaved,
}: {
  /** `null` = closed. */
  paperId: string | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const queryClient = useQueryClient();
  const open = paperId !== null;

  const paperQuery = useQuery({
    queryKey: questionBankKeys.paper(paperId ?? "none"),
    queryFn: async () => {
      const result = await getPaperAction({ paperId: paperId ?? "" });
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
    enabled: open,
  });
  const paper = paperQuery.data;

  const bankQuery = useQuery({
    queryKey: questionBankKeys.questions({
      subjectId: paper?.subjectId,
      classId: paper?.classId,
      builder: "1",
    }),
    queryFn: async () => {
      const result = await listQuestionsAction({
        subjectId: paper?.subjectId ?? "",
      });
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
    enabled: open && paper !== undefined,
  });

  const [lines, setLines] = React.useState<BuilderLine[]>([]);
  const [saving, setSaving] = React.useState(false);
  // Hydrate the editable line list once per opened paper (state-adjustment
  // during render — no effect, no cascading re-render).
  const [hydratedFor, setHydratedFor] = React.useState<string | null>(null);
  if (!open && hydratedFor !== null) {
    setHydratedFor(null);
  } else if (open && paper !== undefined && hydratedFor !== paper.id) {
    setHydratedFor(paper.id);
    setLines(linesFromDetail(paper));
  }

  const inPaper = new Set(lines.map((line) => line.questionId));
  const totalMarks = lines.reduce(
    (sum, line) => sum + (line.marksOverride ?? line.defaultMarks),
    0,
  );

  const add = (question: QuestionListItemDto): void => {
    setLines((current) => [
      ...current,
      {
        questionId: question.id,
        sectionLabel: null,
        marksOverride: null,
        stemPreview: question.stemPreview,
        questionType: question.questionType,
        defaultMarks: question.defaultMarks,
      },
    ]);
  };
  const remove = (questionId: string): void => {
    setLines((current) =>
      current.filter((line) => line.questionId !== questionId),
    );
  };
  const setOverride = (questionId: string, raw: string): void => {
    const value = raw === "" ? null : Number(raw);
    setLines((current) =>
      current.map((line) =>
        line.questionId === questionId
          ? {
              ...line,
              marksOverride:
                value === null || Number.isNaN(value)
                  ? null
                  : Math.max(1, Math.min(100, Math.trunc(value))),
            }
          : line,
      ),
    );
  };

  const save = async (): Promise<void> => {
    if (paperId === null) return;
    setSaving(true);
    try {
      const result = await setPaperQuestionsAction({
        paperId,
        lines: lines.map((line) => ({
          questionId: line.questionId,
          sectionLabel: line.sectionLabel,
          marksOverride: line.marksOverride,
        })),
      });
      if (!result.ok) {
        toast.error(result.error.error.message);
        return;
      }
      toast.success(`Saved — ${result.data.totalMarks} marks on the paper.`);
      void queryClient.invalidateQueries({ queryKey: questionBankKeys.all });
      onSaved();
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex w-full flex-col sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{paper?.title ?? "Paper builder"}</SheetTitle>
          <SheetDescription>
            {paper !== undefined
              ? `Running total ${totalMarks} / target ${paper.totalMarks} marks · ${lines.length} question(s)`
              : "Loading…"}
          </SheetDescription>
        </SheetHeader>

        {paperQuery.isPending ? (
          <Skeleton className="m-4 h-64" />
        ) : paper === undefined ? null : (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4">
            <div className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold">On the paper</h3>
              {lines.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Nothing yet — add questions from the bank below.
                </p>
              ) : (
                lines.map((line, index) => (
                  <div
                    key={line.questionId}
                    className="flex items-center gap-2 rounded-md border p-2"
                  >
                    <span className="w-6 text-right text-sm text-muted-foreground tabular-nums">
                      {index + 1}.
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {line.stemPreview}
                    </span>
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      className="w-20"
                      value={line.marksOverride ?? ""}
                      placeholder={String(line.defaultMarks)}
                      onChange={(event) =>
                        setOverride(line.questionId, event.target.value)
                      }
                      aria-label="Marks override"
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => remove(line.questionId)}
                    >
                      Remove
                    </Button>
                  </div>
                ))
              )}
            </div>

            <Separator />

            <div className="flex flex-col gap-2 pb-4">
              <h3 className="text-sm font-semibold">Subject bank</h3>
              {bankQuery.isPending ? (
                <Skeleton className="h-32" />
              ) : (bankQuery.data ?? []).filter((q) => !inPaper.has(q.id))
                  .length === 0 ? (
                <EmptyState
                  title="No more questions"
                  description="Everything in this subject's bank is already on the paper."
                />
              ) : (
                (bankQuery.data ?? [])
                  .filter((question) => !inPaper.has(question.id))
                  .map((question) => (
                    <div
                      key={question.id}
                      className="flex items-center gap-2 rounded-md border p-2"
                    >
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {question.stemPreview}
                      </span>
                      <Badge variant="outline">
                        {QUESTION_TYPE_LABELS[question.questionType]}
                      </Badge>
                      <span className="text-sm text-muted-foreground tabular-nums">
                        {question.defaultMarks}m
                      </span>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => add(question)}
                      >
                        Add
                      </Button>
                    </div>
                  ))
              )}
            </div>
          </div>
        )}

        <SheetFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Close
          </Button>
          <Button onClick={() => void save()} disabled={saving || paper === undefined}>
            {saving ? "Saving…" : "Save paper"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
