"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { useConfirm } from "@/components/confirm";
import { ComboBox, FormDialog } from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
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
  createTopicAction,
  deleteTopicAction,
  listTopicsAction,
  updateTopicAction,
} from "../actions";
import type { PickerOption } from "../hooks";
import type { TopicDto } from "../schemas";
import { questionBankKeys } from "./question-bank-screen";

/**
 * Topic taxonomy (08 §4.1): subject-scoped (optionally class-scoped) topic
 * chapters that organize the bank and drive blueprint quotas. Deleting a
 * topic with questions is refused server-side (`QBK_TOPIC_IN_USE`).
 */

const formSchema = z.object({
  subjectId: z.uuid("Pick a subject"),
  classId: z.string(),
  name: z.string().trim().min(1, "Required").max(120),
});
type FormInput = z.infer<typeof formSchema>;

export function TopicsTab({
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
  const [subjectId, setSubjectId] = React.useState<string | undefined>();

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
  const [editing, setEditing] = React.useState<TopicDto | null>(null);

  const form = useForm<FormInput>({
    resolver: zodResolver(formSchema),
    defaultValues: { subjectId: "", classId: "", name: "" },
  });

  const openCreate = (): void => {
    setEditing(null);
    form.reset({ subjectId: subjectId ?? "", classId: "", name: "" });
    setDialogOpen(true);
  };
  const openEdit = (topic: TopicDto): void => {
    setEditing(topic);
    form.reset({
      subjectId: topic.subjectId,
      classId: topic.classId ?? "",
      name: topic.name,
    });
    setDialogOpen(true);
  };

  const remove = async (topic: TopicDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Delete topic '${topic.name}'?`,
      description:
        topic.questionCount > 0
          ? `It still has ${topic.questionCount} question(s) — move them first.`
          : "Questions keep working; only the taxonomy entry goes away.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteTopicAction({ topicId: topic.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Topic deleted.");
    refresh();
  };

  const classNameById = new Map(
    classOptions.map((option) => [option.value, option.label]),
  );
  const subjectNameById = new Map(
    subjectOptions.map((option) => [option.value, option.label]),
  );
  const rows = topicsQuery.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-2">
        <ComboBox
          options={subjectOptions}
          value={subjectId}
          onValueChange={setSubjectId}
          placeholder="All subjects"
          clearable
          className="w-44"
        />
        {canCreate ? (
          <Button size="sm" className="ml-auto" onClick={openCreate}>
            <PlusIcon data-icon="inline-start" />
            Add topic
          </Button>
        ) : null}
      </div>

      {topicsQuery.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No topics yet"
          description="Topics organize the bank by chapter and drive blueprint quotas."
        />
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Topic</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>Class</TableHead>
                <TableHead className="text-right">Questions</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((topic) => (
                <TableRow key={topic.id}>
                  <TableCell className="font-medium">{topic.name}</TableCell>
                  <TableCell>
                    {subjectNameById.get(topic.subjectId) ?? "—"}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {topic.classId === null
                      ? "All classes"
                      : (classNameById.get(topic.classId) ?? "—")}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {topic.questionCount}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => openEdit(topic)}
                    >
                      Rename
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive"
                      onClick={() => void remove(topic)}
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

      <FormDialog<FormInput, { topicId: string }>
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        title={editing === null ? "Add topic" : `Rename '${editing.name}'`}
        form={form}
        submitLabel={editing === null ? "Add" : "Save"}
        onSubmit={(values) =>
          editing === null
            ? createTopicAction({
                subjectId: values.subjectId,
                classId: values.classId === "" ? null : values.classId,
                name: values.name,
              })
            : updateTopicAction({ topicId: editing.id, name: values.name })
        }
        onSuccess={() => {
          toast.success(editing === null ? "Topic added." : "Topic renamed.");
          refresh();
        }}
      >
        {editing === null ? (
          <>
            <FormField
              control={form.control}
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
              control={form.control}
              name="classId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Class (optional)</FormLabel>
                  <FormControl>
                    <ComboBox
                      options={classOptions}
                      value={field.value === "" ? undefined : field.value}
                      onValueChange={(value) => field.onChange(value ?? "")}
                      placeholder="All classes"
                      clearable
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </>
        ) : null}
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Grammar — Tenses" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormDialog>
    </div>
  );
}
