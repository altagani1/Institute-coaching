"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { useFieldArray, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { ComboBox, FormDialog, FormRow } from "@/components/forms";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

import {
  createQuestionAction,
  listTopicsAction,
  updateQuestionAction,
} from "../actions";
import type { PickerOption } from "../hooks";
import {
  DIFFICULTIES,
  QUESTION_TYPE_LABELS,
  QUESTION_TYPES,
  type QuestionDetailDto,
  type QuestionInput,
  type QuestionMutationResult,
} from "../schemas";
import { questionBankKeys } from "./question-bank-screen";

/**
 * Author/edit one question (08 §4.1). The wire contract is the
 * `QuestionInput` discriminated union; the form uses one flat schema whose
 * `superRefine` mirrors the per-type conditional fields (MCQ 2–6 options
 * with ≥1 correct; true/false a correct answer; short/long an optional
 * model answer) so errors land inline. Near-duplicate hits surface as a
 * NON-BLOCKING warning toast after save (trigram dedupe, 08 §4.1).
 */

const optionSchema = z.object({
  body: z.string().trim().min(1, "Required").max(2000),
  isCorrect: z.boolean(),
});

const formSchema = z
  .object({
    subjectId: z.uuid("Pick a subject"),
    topicId: z.string(),
    questionType: z.enum(QUESTION_TYPES),
    difficulty: z.enum(DIFFICULTIES),
    body: z.string().trim().min(1, "Required").max(20_000),
    defaultMarks: z.coerce.number<number>().int().min(1).max(100),
    options: z.array(optionSchema).max(6),
    correctBoolean: z.enum(["true", "false"]),
    modelAnswer: z.string().trim().max(20_000),
  })
  .superRefine((values, ctx) => {
    if (values.questionType === "mcq") {
      if (values.options.length < 2) {
        ctx.addIssue({
          code: "custom",
          message: "An MCQ needs at least 2 options.",
          path: ["options"],
        });
      } else if (!values.options.some((option) => option.isCorrect)) {
        ctx.addIssue({
          code: "custom",
          message: "Mark at least one option as correct.",
          path: ["options"],
        });
      }
    }
  });
type FormInput = z.infer<typeof formSchema>;

function toWire(values: FormInput): QuestionInput {
  const base = {
    subjectId: values.subjectId,
    topicId: values.topicId === "" ? null : values.topicId,
    difficulty: values.difficulty,
    body: values.body,
    defaultMarks: values.defaultMarks,
  };
  switch (values.questionType) {
    case "mcq":
      return { ...base, questionType: "mcq", options: values.options };
    case "true_false":
      return {
        ...base,
        questionType: "true_false",
        correctBoolean: values.correctBoolean === "true",
      };
    case "short":
      return {
        ...base,
        questionType: "short",
        modelAnswer: values.modelAnswer === "" ? null : values.modelAnswer,
      };
    case "long":
      return {
        ...base,
        questionType: "long",
        modelAnswer: values.modelAnswer === "" ? null : values.modelAnswer,
      };
  }
}

const BLANK_OPTIONS = [
  { body: "", isCorrect: false },
  { body: "", isCorrect: false },
  { body: "", isCorrect: false },
  { body: "", isCorrect: false },
];

export function QuestionFormDialog({
  open,
  onOpenChange,
  editing,
  subjectOptions,
  defaultSubjectId,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Existing question when editing; null = create. */
  editing: QuestionDetailDto | null;
  subjectOptions: readonly PickerOption[];
  defaultSubjectId?: string | undefined;
  onSaved: () => void;
}) {
  const blank = React.useCallback(
    (): FormInput =>
      editing === null
        ? {
            subjectId: defaultSubjectId ?? "",
            topicId: "",
            questionType: "mcq",
            difficulty: "medium",
            body: "",
            defaultMarks: 1,
            options: BLANK_OPTIONS,
            correctBoolean: "true",
            modelAnswer: "",
          }
        : {
            subjectId: editing.subjectId,
            topicId: editing.topicId ?? "",
            questionType: editing.questionType,
            difficulty: editing.difficulty,
            body: editing.body,
            defaultMarks: editing.defaultMarks,
            options:
              editing.options.length > 0
                ? editing.options.map((option) => ({
                    body: option.body,
                    isCorrect: option.isCorrect,
                  }))
                : BLANK_OPTIONS,
            correctBoolean: editing.correctBoolean === false ? "false" : "true",
            modelAnswer: editing.modelAnswer ?? "",
          },
    [editing, defaultSubjectId],
  );

  const form = useForm<FormInput>({
    resolver: zodResolver(formSchema),
    defaultValues: blank(),
  });
  React.useEffect(() => {
    if (open) form.reset(blank());
  }, [open, form, blank]);

  const optionsArray = useFieldArray({ control: form.control, name: "options" });
  const subjectId = form.watch("subjectId");
  const questionType = form.watch("questionType");

  const topicsQuery = useQuery({
    queryKey: questionBankKeys.topics(subjectId === "" ? undefined : subjectId),
    queryFn: async () => {
      const result = await listTopicsAction(
        subjectId === "" ? {} : { subjectId },
      );
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
    enabled: open,
  });

  return (
    <FormDialog<FormInput, QuestionMutationResult>
      open={open}
      onOpenChange={onOpenChange}
      title={editing === null ? "Add question" : "Edit question"}
      description="Questions live in the bank; papers assemble from it."
      form={form}
      submitLabel={editing === null ? "Add" : "Save"}
      onSubmit={(values) =>
        editing === null
          ? createQuestionAction(toWire(values))
          : updateQuestionAction({
              questionId: editing.id,
              question: toWire(values),
            })
      }
      onSuccess={(data) => {
        if (data?.similar != null) {
          toast.warning("A similar question already exists in the bank.", {
            description: data.similar.stemPreview,
          });
        } else {
          toast.success(editing === null ? "Question added." : "Question saved.");
        }
        onSaved();
      }}
    >
      <FormRow>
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
                  onValueChange={(value) => {
                    field.onChange(value ?? "");
                    form.setValue("topicId", "");
                  }}
                  placeholder="Subject"
                  disabled={editing !== null}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="topicId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Topic (optional)</FormLabel>
              <FormControl>
                <ComboBox
                  options={(topicsQuery.data ?? []).map((topic) => ({
                    value: topic.id,
                    label: topic.name,
                  }))}
                  value={field.value === "" ? undefined : field.value}
                  onValueChange={(value) => field.onChange(value ?? "")}
                  placeholder="No topic"
                  clearable
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormRow>
        <FormField
          control={form.control}
          name="questionType"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Type</FormLabel>
              <FormControl>
                <ComboBox
                  options={QUESTION_TYPES.map((type) => ({
                    value: type,
                    label: QUESTION_TYPE_LABELS[type],
                  }))}
                  value={field.value}
                  onValueChange={(value) => field.onChange(value ?? "mcq")}
                  disabled={editing !== null}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="difficulty"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Difficulty</FormLabel>
              <FormControl>
                <ComboBox
                  options={DIFFICULTIES.map((level) => ({
                    value: level,
                    label: level,
                  }))}
                  value={field.value}
                  onValueChange={(value) => field.onChange(value ?? "medium")}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="defaultMarks"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Marks</FormLabel>
              <FormControl>
                <Input type="number" min={1} max={100} {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormField
        control={form.control}
        name="body"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Question</FormLabel>
            <FormControl>
              <Textarea rows={4} placeholder="Write the question stem…" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      {questionType === "mcq" ? (
        <div className="flex flex-col gap-2">
          <FormLabel>Options (tick the correct ones)</FormLabel>
          {optionsArray.fields.map((item, index) => (
            <div key={item.id} className="flex items-center gap-2">
              <FormField
                control={form.control}
                name={`options.${index}.isCorrect`}
                render={({ field }) => (
                  <FormItem>
                    <FormControl>
                      <Checkbox
                        checked={field.value}
                        onCheckedChange={(checked) =>
                          field.onChange(checked === true)
                        }
                        aria-label={`Option ${index + 1} correct`}
                      />
                    </FormControl>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name={`options.${index}.body`}
                render={({ field }) => (
                  <FormItem className="flex-1">
                    <FormControl>
                      <Input placeholder={`Option ${index + 1}`} {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={optionsArray.fields.length <= 2}
                onClick={() => optionsArray.remove(index)}
              >
                Remove
              </Button>
            </div>
          ))}
          <div className="flex items-center justify-between">
            <p className="text-sm text-destructive">
              {form.formState.errors.options?.root?.message ??
                form.formState.errors.options?.message}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={optionsArray.fields.length >= 6}
              onClick={() => optionsArray.append({ body: "", isCorrect: false })}
            >
              Add option
            </Button>
          </div>
        </div>
      ) : null}

      {questionType === "true_false" ? (
        <FormField
          control={form.control}
          name="correctBoolean"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Correct answer</FormLabel>
              <FormControl>
                <ComboBox
                  options={[
                    { value: "true", label: "True" },
                    { value: "false", label: "False" },
                  ]}
                  value={field.value}
                  onValueChange={(value) => field.onChange(value ?? "true")}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      ) : null}

      {questionType === "short" || questionType === "long" ? (
        <FormField
          control={form.control}
          name="modelAnswer"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Model answer (optional, for the answer key)</FormLabel>
              <FormControl>
                <Textarea rows={3} {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      ) : null}
    </FormDialog>
  );
}
