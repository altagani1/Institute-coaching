"use client";

import { useQueryClient } from "@tanstack/react-query";
import { PinIcon, StickyNoteIcon, WifiOffIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { ErrorState } from "@/components/states/error-state";
import { EmptyState } from "@/components/states/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { addStudentNoteAction } from "@/features/students/actions";
import { useStudentNotes } from "@/features/students/hooks";
import { studentKeys } from "@/features/students/keys";

/**
 * Notes tab — category O (07 §3.3): online-only. Reads via React Query →
 * GET Route Handler (06 §6.2), writes via the `addStudentNote` Server
 * Action. Offline renders a calm "requires connection" state — never an
 * error (06 §5 table).
 */
export function NotesTab({
  studentId,
  canEdit,
  online,
}: {
  studentId: string;
  canEdit: boolean;
  online: boolean;
}) {
  const queryClient = useQueryClient();
  const notes = useStudentNotes(studentId, online);
  const [body, setBody] = React.useState("");
  const [saving, setSaving] = React.useState(false);

  if (!online) {
    return (
      <EmptyState
        icon={WifiOffIcon}
        title="Notes require a connection"
        description="Staff notes are online-only. They will load as soon as you are back online."
      />
    );
  }

  const submit = async (): Promise<void> => {
    if (body.trim() === "") return;
    setSaving(true);
    const result = await addStudentNoteAction({ studentId, body: body.trim() });
    setSaving(false);
    if (result.ok) {
      setBody("");
      toast.success("Note added");
      void queryClient.invalidateQueries({ queryKey: studentKeys.notes(studentId) });
    } else {
      toast.error(result.error.error.message, {
        description: result.error.error.code,
      });
    }
  };

  return (
    <div className="flex max-w-2xl flex-col gap-4">
      {canEdit ? (
        <div className="flex flex-col gap-2">
          <Textarea
            placeholder="Add a staff note…"
            rows={2}
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
          <Button
            className="self-end"
            size="sm"
            disabled={body.trim() === "" || saving}
            onClick={() => void submit()}
          >
            Add note
          </Button>
        </div>
      ) : null}

      {notes.isPending ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : notes.isError ? (
        <ErrorState
          title="Could not load notes"
          description="Check your connection and try again."
          onRetry={() => void notes.refetch()}
        />
      ) : notes.data.length === 0 ? (
        <EmptyState
          icon={StickyNoteIcon}
          title="No notes yet"
          description="Running staff notes about this student appear here."
        />
      ) : (
        <ol className="flex flex-col gap-3">
          {notes.data.map((note) => (
            <li key={note.id} className="rounded-lg border p-3">
              <p className="text-sm whitespace-pre-wrap">{note.body}</p>
              <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                {note.isPinned ? <PinIcon className="size-3" /> : null}
                {note.authorName ?? "Staff"} ·{" "}
                {new Date(note.createdAt).toLocaleDateString("en-PK", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })}
              </p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
