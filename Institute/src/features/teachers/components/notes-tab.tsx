"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { NotebookPenIcon } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { RecordSyncChip } from "@/components/data-table";
import { SubmitButton } from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
import { Card, CardContent } from "@/components/ui/card";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type { OfflineDb } from "@/offline/db";

import { usePerformanceNotes } from "../hooks";
import { enqueueAddPerformanceNote } from "../mutations.offline";
import { performanceNoteSchema, type PerformanceNoteInput } from "../schemas";

/**
 * Performance notes (07 §4.3 `teacher_performance_notes`): admin-only
 * visibility AND writes — the tab itself is permission-hidden by the detail
 * shell. Adding is offline-capable (outbox `master.create`).
 */
export function NotesTab({
  db,
  teacherId,
}: {
  db: OfflineDb;
  teacherId: string;
}) {
  const notes = usePerformanceNotes(db, teacherId);

  const form = useForm<PerformanceNoteInput>({
    resolver: zodResolver(performanceNoteSchema),
    defaultValues: { body: "", rating: "" },
  });

  const submit = form.handleSubmit(async (values) => {
    await enqueueAddPerformanceNote(db, teacherId, values);
    form.reset();
    toast.success("Note saved on this device — will sync");
  });

  return (
    <div className="flex flex-col gap-4">
      <Form {...form}>
        <form
          onSubmit={(event) => void submit(event)}
          noValidate
          className="flex flex-col gap-3 rounded-md border p-4"
        >
          <FormField
            control={form.control}
            name="body"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Add a note</FormLabel>
                <FormControl>
                  <Textarea
                    rows={3}
                    placeholder="Observation, review outcome, parent feedback…"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <div className="flex items-end justify-between gap-3">
            <FormField
              control={form.control}
              name="rating"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Rating</FormLabel>
                  <Select
                    value={field.value === "" ? "none" : field.value}
                    onValueChange={(value) =>
                      field.onChange(value === "none" ? "" : value)
                    }
                  >
                    <FormControl>
                      <SelectTrigger className="w-36">
                        <SelectValue placeholder="Unrated" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="none">Unrated</SelectItem>
                      {["5", "4", "3", "2", "1"].map((value) => (
                        <SelectItem key={value} value={value}>
                          {"★".repeat(Number(value))}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <SubmitButton pending={form.formState.isSubmitting} size="sm">
              Add note
            </SubmitButton>
          </div>
        </form>
      </Form>

      {notes === undefined ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 2 }, (_, i) => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
      ) : notes.length === 0 ? (
        <EmptyState
          icon={NotebookPenIcon}
          title="No performance notes"
          description="Notes are only visible to administrators."
        />
      ) : (
        <div className="flex flex-col gap-2">
          {notes.map((note) => (
            <Card key={note.id}>
              <CardContent className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {note.rating != null ? (
                      <span
                        aria-label={`Rated ${note.rating} of 5`}
                        className="text-sm text-status-late"
                      >
                        {"★".repeat(note.rating)}
                        <span className="text-muted-foreground/40">
                          {"★".repeat(5 - note.rating)}
                        </span>
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        Unrated
                      </span>
                    )}
                    <RecordSyncChip entityId={note.id} row={note} />
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {note.created_at
                      ? new Date(note.created_at).toLocaleDateString("en-PK", {
                          day: "numeric",
                          month: "short",
                          year: "numeric",
                        })
                      : "just now"}
                  </span>
                </div>
                <p className="text-sm whitespace-pre-wrap">{note.body}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
