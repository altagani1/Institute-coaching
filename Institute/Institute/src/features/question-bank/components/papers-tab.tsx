"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, ShuffleIcon } from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { useConfirm } from "@/components/confirm";
import { ComboBox, FormDialog, FormRow } from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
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
  archivePaperAction,
  createPaperAction,
  deleteDraftPaperAction,
  finalizePaperAction,
  generateRandomPaperAction,
  listPapersAction,
} from "../actions";
import type { PickerOption } from "../hooks";
import {
  QUESTION_TYPE_LABELS,
  QUESTION_TYPES,
  type PaperListItemDto,
  type PaperStatusValue,
} from "../schemas";
import { PaperBuilderSheet } from "./paper-builder-sheet";
import { questionBankKeys } from "./question-bank-screen";

/**
 * Papers (08 §4.2/§4.3): drafts assemble in the builder (manual picks or the
 * random blueprint solver), FINALIZE freezes the total and bumps every
 * question's `usage_count`, and only finalized/archived papers print —
 * `GET /api/v1/exports/papers/{id}` (+`?key=1` for the answer key).
 */

const statusVariant: Record<
  PaperStatusValue,
  "default" | "secondary" | "outline"
> = { draft: "secondary", finalized: "default", archived: "outline" };

const createSchema = z.object({
  subjectId: z.uuid("Pick a subject"),
  classId: z.uuid("Pick a class"),
  title: z.string().trim().min(1, "Required").max(200),
  durationMinutes: z.coerce.number<number>().int().min(5).max(600),
  totalMarks: z.coerce.number<number>().int().min(1).max(1000),
});
type CreateInput = z.infer<typeof createSchema>;

const blueprintSchema = z
  .object({
    subjectId: z.uuid("Pick a subject"),
    classId: z.uuid("Pick a class"),
    title: z.string().trim().min(1, "Required").max(200),
    durationMinutes: z.coerce.number<number>().int().min(5).max(600),
    questionType: z.enum(QUESTION_TYPES),
    marksEach: z.coerce.number<number>().int().min(1).max(100),
    easy: z.coerce.number<number>().int().min(0).max(100),
    medium: z.coerce.number<number>().int().min(0).max(100),
    hard: z.coerce.number<number>().int().min(0).max(100),
  })
  .refine((values) => values.easy + values.medium + values.hard > 0, {
    message: "Ask for at least one question.",
    path: ["easy"],
  });
type BlueprintFormInput = z.infer<typeof blueprintSchema>;

export function PapersTab({
  subjectOptions,
  classOptions,
  canCreate,
}: {
  subjectOptions: readonly PickerOption[];
  classOptions: readonly PickerOption[];
  canCreate: boolean;
}) {
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  const papersQuery = useQuery({
    queryKey: questionBankKeys.papers(),
    queryFn: async () => {
      const result = await listPapersAction({});
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
  });
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: questionBankKeys.all });
  };

  const [createOpen, setCreateOpen] = React.useState(false);
  const [blueprintOpen, setBlueprintOpen] = React.useState(false);
  const [builderPaperId, setBuilderPaperId] = React.useState<string | null>(
    null,
  );

  const createForm = useForm<CreateInput>({
    resolver: zodResolver(createSchema),
    defaultValues: {
      subjectId: "",
      classId: "",
      title: "",
      durationMinutes: 120,
      totalMarks: 50,
    },
  });
  const blueprintForm = useForm<BlueprintFormInput>({
    resolver: zodResolver(blueprintSchema),
    defaultValues: {
      subjectId: "",
      classId: "",
      title: "",
      durationMinutes: 120,
      questionType: "short",
      marksEach: 5,
      easy: 3,
      medium: 4,
      hard: 3,
    },
  });

  const finalize = async (paper: PaperListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Finalize '${paper.title}'?`,
      description:
        "The paper locks for printing and each included question's usage count advances. Corrections afterwards need an archived copy.",
      confirmLabel: "Finalize",
    });
    if (!confirmed) return;
    const result = await finalizePaperAction({ paperId: paper.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success(`Finalized at ${result.data.totalMarks} marks.`);
    refresh();
  };

  const archive = async (paper: PaperListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Archive '${paper.title}'?`,
      description: "Archived papers stay printable but no longer attach to tests.",
      confirmLabel: "Archive",
    });
    if (!confirmed) return;
    const result = await archivePaperAction({ paperId: paper.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Paper archived.");
    refresh();
  };

  const removeDraft = async (paper: PaperListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Delete draft '${paper.title}'?`,
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteDraftPaperAction({ paperId: paper.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Draft deleted.");
    refresh();
  };

  const subjectNameById = new Map(
    subjectOptions.map((option) => [option.value, option.label]),
  );
  const classNameById = new Map(
    classOptions.map((option) => [option.value, option.label]),
  );
  const rows = papersQuery.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      {canCreate ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              blueprintForm.reset();
              setBlueprintOpen(true);
            }}
          >
            <ShuffleIcon data-icon="inline-start" />
            Random paper
          </Button>
          <Button
            size="sm"
            onClick={() => {
              createForm.reset();
              setCreateOpen(true);
            }}
          >
            <PlusIcon data-icon="inline-start" />
            New paper
          </Button>
        </div>
      ) : null}

      {papersQuery.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No papers yet"
          description="Assemble a paper manually, from a random blueprint, or with AI."
        />
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Title</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>Class</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Questions</TableHead>
                <TableHead className="text-right">Marks</TableHead>
                <TableHead className="text-right">Minutes</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((paper) => (
                <TableRow key={paper.id}>
                  <TableCell className="font-medium">
                    {paper.title}
                    {paper.generation !== "manual" ? (
                      <Badge variant="outline" className="ml-2">
                        {paper.generation}
                      </Badge>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    {subjectNameById.get(paper.subjectId) ?? "—"}
                  </TableCell>
                  <TableCell>{classNameById.get(paper.classId) ?? "—"}</TableCell>
                  <TableCell>
                    <Badge variant={statusVariant[paper.status]}>
                      {paper.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {paper.questionCount}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {paper.totalMarks}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {paper.durationMinutes}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {paper.status === "draft" ? (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setBuilderPaperId(paper.id)}
                        >
                          Builder
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void finalize(paper)}
                        >
                          Finalize
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-destructive"
                          onClick={() => void removeDraft(paper)}
                        >
                          Delete
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button variant="ghost" size="sm" asChild>
                          <a
                            href={`/api/v1/exports/papers/${paper.id}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Print
                          </a>
                        </Button>
                        <Button variant="ghost" size="sm" asChild>
                          <a
                            href={`/api/v1/exports/papers/${paper.id}?key=1`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Answer key
                          </a>
                        </Button>
                        {paper.status === "finalized" ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void archive(paper)}
                          >
                            Archive
                          </Button>
                        ) : null}
                      </>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Manual paper shell — questions attach in the builder. */}
      <FormDialog<CreateInput, { paperId: string }>
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="New paper"
        description="Create the shell, then pick questions in the builder."
        form={createForm}
        submitLabel="Create"
        onSubmit={(values) => createPaperAction(values)}
        onSuccess={(data) => {
          toast.success("Draft paper created — add questions.");
          refresh();
          if (data !== undefined) setBuilderPaperId(data.paperId);
        }}
      >
        <FormRow>
          <FormField
            control={createForm.control}
            name="subjectId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Subject</FormLabel>
                <FormControl>
                  <ComboBox
                    options={subjectOptions}
                    value={field.value === "" ? undefined : field.value}
                    onValueChange={(value) => field.onChange(value ?? "")}
                    placeholder="Subject"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={createForm.control}
            name="classId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Class</FormLabel>
                <FormControl>
                  <ComboBox
                    options={classOptions}
                    value={field.value === "" ? undefined : field.value}
                    onValueChange={(value) => field.onChange(value ?? "")}
                    placeholder="Class"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormRow>
          <FormField
            control={createForm.control}
            name="title"
            render={({ field }) => (
              <FormItem className="flex-1">
                <FormLabel>Title</FormLabel>
                <FormControl>
                  <Input placeholder="e.g. English — Mid-term" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={createForm.control}
            name="durationMinutes"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Minutes</FormLabel>
                <FormControl>
                  <Input type="number" min={5} max={600} {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormField
          control={createForm.control}
          name="totalMarks"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Target total marks</FormLabel>
              <FormControl>
                <Input type="number" min={1} max={1000} {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormDialog>

      {/* Random blueprint (one section; the solver enforces quotas). */}
      <FormDialog<BlueprintFormInput, { paperId: string; totalMarks: number }>
        open={blueprintOpen}
        onOpenChange={setBlueprintOpen}
        title="Random paper"
        description="A deterministic pick from the bank — recently used questions are avoided."
        form={blueprintForm}
        submitLabel="Generate"
        onSubmit={(values) =>
          generateRandomPaperAction({
            subjectId: values.subjectId,
            classId: values.classId,
            title: values.title,
            durationMinutes: values.durationMinutes,
            excludeUsedWithinDays: 180,
            sections: [
              {
                label: "Section A",
                questionType: values.questionType,
                count: values.easy + values.medium + values.hard,
                marksEach: values.marksEach,
                difficultyMix: {
                  easy: values.easy,
                  medium: values.medium,
                  hard: values.hard,
                },
                topicQuotas: [],
              },
            ],
          })
        }
        onSuccess={(data) => {
          toast.success(
            data === undefined
              ? "Draft paper generated."
              : `Draft generated at ${data.totalMarks} marks — review it in the builder.`,
          );
          refresh();
          if (data !== undefined) setBuilderPaperId(data.paperId);
        }}
      >
        <FormRow>
          <FormField
            control={blueprintForm.control}
            name="subjectId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Subject</FormLabel>
                <FormControl>
                  <ComboBox
                    options={subjectOptions}
                    value={field.value === "" ? undefined : field.value}
                    onValueChange={(value) => field.onChange(value ?? "")}
                    placeholder="Subject"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={blueprintForm.control}
            name="classId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Class</FormLabel>
                <FormControl>
                  <ComboBox
                    options={classOptions}
                    value={field.value === "" ? undefined : field.value}
                    onValueChange={(value) => field.onChange(value ?? "")}
                    placeholder="Class"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormRow>
          <FormField
            control={blueprintForm.control}
            name="title"
            render={({ field }) => (
              <FormItem className="flex-1">
                <FormLabel>Title</FormLabel>
                <FormControl>
                  <Input placeholder="e.g. English — Mid-term" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={blueprintForm.control}
            name="durationMinutes"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Minutes</FormLabel>
                <FormControl>
                  <Input type="number" min={5} max={600} {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormRow>
          <FormField
            control={blueprintForm.control}
            name="questionType"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Question type</FormLabel>
                <FormControl>
                  <ComboBox
                    options={QUESTION_TYPES.map((type) => ({
                      value: type,
                      label: QUESTION_TYPE_LABELS[type],
                    }))}
                    value={field.value}
                    onValueChange={(value) => field.onChange(value ?? "short")}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={blueprintForm.control}
            name="marksEach"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Marks each</FormLabel>
                <FormControl>
                  <Input type="number" min={1} max={100} {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormRow>
          {(["easy", "medium", "hard"] as const).map((level) => (
            <FormField
              key={level}
              control={blueprintForm.control}
              name={level}
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="capitalize">{level}</FormLabel>
                  <FormControl>
                    <Input type="number" min={0} max={100} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          ))}
        </FormRow>
      </FormDialog>

      <PaperBuilderSheet
        paperId={builderPaperId}
        onOpenChange={(open) => {
          if (!open) setBuilderPaperId(null);
        }}
        onSaved={refresh}
      />
    </div>
  );
}
