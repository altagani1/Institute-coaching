"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SparklesIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { ComboBox } from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";

import {
  approveQuestionDraftAction,
  getAiAvailabilityAction,
  listAiDraftsAction,
  listTopicsAction,
  rejectQuestionDraftAction,
} from "../actions";
import type { PickerOption } from "../hooks";
import type {
  AiDraftDto,
  AiGenerationRequest,
  AiProgressEvent,
} from "../schemas";
import { questionBankKeys } from "./question-bank-screen";

/**
 * AI panel (10-ai.md): SELECT mode assembles a draft paper from EXISTING
 * bank questions; DRAFT mode writes new candidate questions into the review
 * queue — nothing AI-generated reaches students without teacher approval
 * (10 §3.2). Generation streams NDJSON progress from
 * `POST /api/v1/ai/generations`; without `ANTHROPIC_API_KEY` the whole
 * panel degrades to a setup-hint card (10 §7).
 */

const PHASE_LABEL: Record<AiProgressEvent["phase"], string> = {
  queued: "Queued",
  preparing: "Preparing the prompt…",
  generating: "Generating with Claude…",
  validating: "Validating the output…",
  saving: "Saving…",
  done: "Done",
  fell_back: "AI unavailable — fell back to the random generator",
  failed: "Failed",
};

async function streamGeneration(
  request: AiGenerationRequest,
  onEvent: (event: AiProgressEvent) => void,
): Promise<void> {
  const response = await fetch("/api/v1/ai/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!response.ok || response.body === null) {
    const body: unknown = await response.json().catch(() => null);
    const message =
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof (body as { error: { message?: unknown } }).error.message === "string"
        ? (body as { error: { message: string } }).error.message
        : "The AI generation request failed.";
    onEvent({ phase: "failed", message });
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== "") {
        try {
          onEvent(JSON.parse(line) as AiProgressEvent);
        } catch {
          // Malformed line — ignore; the terminal event decides the outcome.
        }
      }
      newline = buffer.indexOf("\n");
    }
  }
}

export function AiTab({
  subjectOptions,
  classOptions,
  canCreate,
}: {
  subjectOptions: readonly PickerOption[];
  classOptions: readonly PickerOption[];
  canCreate: boolean;
}) {
  const queryClient = useQueryClient();

  const availabilityQuery = useQuery({
    queryKey: questionBankKeys.aiAvailability(),
    queryFn: async () => {
      const result = await getAiAvailabilityAction();
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
  });
  const draftsQuery = useQuery({
    queryKey: questionBankKeys.aiDrafts(),
    queryFn: async () => {
      const result = await listAiDraftsAction({ status: "pending" });
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
  });
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: questionBankKeys.all });
  };

  // ── generation form state (kept deliberately compact) ────────────────────
  const [mode, setMode] = React.useState<"select" | "draft">("draft");
  const [subjectId, setSubjectId] = React.useState<string | undefined>();
  const [classId, setClassId] = React.useState<string | undefined>();
  const [title, setTitle] = React.useState("");
  const [questionCount, setQuestionCount] = React.useState(10);
  const [totalMarks, setTotalMarks] = React.useState(50);
  const [guidance, setGuidance] = React.useState("");
  const [running, setRunning] = React.useState(false);
  const [progress, setProgress] = React.useState<AiProgressEvent[]>([]);

  const topicsQuery = useQuery({
    queryKey: questionBankKeys.topics(subjectId),
    queryFn: async () => {
      const result = await listTopicsAction(
        subjectId !== undefined ? { subjectId } : {},
      );
      if (!result.ok) throw new Error(result.error.error.message);
      return result.data;
    },
    enabled: subjectId !== undefined,
  });

  const generate = async (): Promise<void> => {
    if (subjectId === undefined || classId === undefined) {
      toast.error("Pick a subject and class first.");
      return;
    }
    const topicIds = (topicsQuery.data ?? []).map((topic) => topic.id);
    if (mode === "draft" && topicIds.length === 0) {
      toast.error("Draft mode needs at least one topic for the subject.");
      return;
    }
    const request: AiGenerationRequest =
      mode === "select"
        ? {
            mode: "select",
            subjectId,
            classId,
            testSessionId: null,
            title: title === "" ? "AI generated paper" : title,
            durationMinutes: 120,
            totalMarks,
            topicIds: [],
            counts: { mcq: 0, short: questionCount, long: 0, true_false: 0 },
            difficultySplit: { easy: 30, medium: 50, hard: 20 },
          }
        : {
            mode: "draft",
            subjectId,
            classId,
            topicIds,
            questionCount,
            questionTypes: ["mcq", "short"],
            difficultySplit: { easy: 30, medium: 50, hard: 20 },
            guidance,
          };

    setRunning(true);
    setProgress([]);
    try {
      await streamGeneration(request, (event) => {
        setProgress((current) => [...current, event]);
        if (event.phase === "done" || event.phase === "fell_back") {
          toast.success(
            event.phase === "fell_back"
              ? "AI was unavailable — a random draft paper was generated instead."
              : mode === "select"
                ? "Draft paper assembled — review it under Papers."
                : "Question drafts are ready for review below.",
          );
          refresh();
        }
        if (event.phase === "failed") {
          toast.error(event.message ?? "The AI generation failed.");
        }
      });
    } finally {
      setRunning(false);
    }
  };

  // ── review queue ──────────────────────────────────────────────────────────
  const approve = async (draft: AiDraftDto): Promise<void> => {
    const result = await approveQuestionDraftAction({
      draftId: draft.id,
      edits: {},
    });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Draft approved into the bank.");
    refresh();
  };
  const reject = async (draft: AiDraftDto): Promise<void> => {
    const note = window.prompt("Why is this draft rejected? (kept for tuning)");
    if (note === null || note.trim() === "") return;
    const result = await rejectQuestionDraftAction({
      draftId: draft.id,
      note: note.trim(),
    });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Draft rejected.");
    refresh();
  };

  if (availabilityQuery.isPending) {
    return <Skeleton className="h-48 w-full" />;
  }
  const availability = availabilityQuery.data;
  if (availability === undefined || !availability.available) {
    return (
      <EmptyState
        icon={SparklesIcon}
        title="AI generation is not configured"
        description={
          availability?.reason === "disabled_for_institute"
            ? "AI features are switched off for this institute."
            : "Set ANTHROPIC_API_KEY on the server to enable AI paper generation and question drafting. Everything else in the question bank works without it."
        }
      />
    );
  }

  const drafts = draftsQuery.data ?? [];

  return (
    <div className="flex flex-col gap-6">
      {canCreate ? (
        <Card>
          <CardHeader>
            <CardTitle>Generate with AI</CardTitle>
            <CardDescription>
              {availability.generationsUsed} of {availability.generationLimit}{" "}
              generations used this month. Select mode assembles from the
              existing bank; draft mode proposes NEW questions for review.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex flex-wrap items-end gap-2">
              <ComboBox
                options={[
                  { value: "draft", label: "Draft new questions" },
                  { value: "select", label: "Assemble a paper" },
                ]}
                value={mode}
                onValueChange={(value) =>
                  setMode(value === "select" ? "select" : "draft")
                }
                className="w-48"
              />
              <ComboBox
                options={subjectOptions}
                value={subjectId}
                onValueChange={setSubjectId}
                placeholder="Subject"
                className="w-44"
              />
              <ComboBox
                options={classOptions}
                value={classId}
                onValueChange={setClassId}
                placeholder="Class"
                className="w-36"
              />
              <Input
                type="number"
                min={1}
                max={30}
                className="w-24"
                value={questionCount}
                onChange={(event) =>
                  setQuestionCount(
                    Math.max(1, Math.min(30, Number(event.target.value) || 1)),
                  )
                }
                aria-label="Question count"
              />
              {mode === "select" ? (
                <>
                  <Input
                    className="w-56"
                    placeholder="Paper title"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                  <Input
                    type="number"
                    min={1}
                    max={1000}
                    className="w-28"
                    value={totalMarks}
                    onChange={(event) =>
                      setTotalMarks(
                        Math.max(1, Math.min(1000, Number(event.target.value) || 1)),
                      )
                    }
                    aria-label="Total marks"
                  />
                </>
              ) : null}
              <Button onClick={() => void generate()} disabled={running}>
                <SparklesIcon data-icon="inline-start" />
                {running ? "Generating…" : "Generate"}
              </Button>
            </div>
            {mode === "draft" ? (
              <Textarea
                rows={2}
                placeholder="Optional guidance, e.g. 'focus on tenses, Cambridge style'"
                value={guidance}
                onChange={(event) => setGuidance(event.target.value)}
              />
            ) : null}
            {progress.length > 0 ? (
              <Alert>
                <AlertTitle>
                  {PHASE_LABEL[progress[progress.length - 1]!.phase]}
                </AlertTitle>
                <AlertDescription>
                  {progress[progress.length - 1]!.message ??
                    "Long generations keep streaming progress here."}
                </AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold">
          Review queue{" "}
          <span className="text-muted-foreground">({drafts.length} pending)</span>
        </h3>
        {draftsQuery.isPending ? (
          <Skeleton className="h-32 w-full" />
        ) : drafts.length === 0 ? (
          <EmptyState
            title="Nothing to review"
            description="AI question drafts land here — approve them into the bank or reject with a note."
          />
        ) : (
          drafts.map((draft) => (
            <Card key={draft.id}>
              <CardContent className="flex flex-col gap-2 pt-4">
                <div className="flex items-center gap-2">
                  {draft.questionType !== null ? (
                    <Badge variant="outline">{draft.questionType}</Badge>
                  ) : null}
                  {draft.difficulty !== null ? (
                    <Badge variant="secondary">{draft.difficulty}</Badge>
                  ) : null}
                  {draft.topicName !== null ? (
                    <span className="text-sm text-muted-foreground">
                      {draft.topicName}
                    </span>
                  ) : null}
                  {draft.similarity !== null ? (
                    <Badge variant="destructive">
                      {(draft.similarity * 100).toFixed(0)}% similar to an
                      existing question
                    </Badge>
                  ) : null}
                </div>
                <p className="text-sm">{draft.stem ?? "—"}</p>
                {draft.options !== null && draft.options.length > 0 ? (
                  <ul className="list-disc pl-5 text-sm text-muted-foreground">
                    {draft.options.map((option, index) => (
                      <li key={index}>{option}</li>
                    ))}
                  </ul>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  Answer: {draft.answerKey}
                </p>
                <div className="flex justify-end gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void reject(draft)}
                  >
                    Reject
                  </Button>
                  <Button size="sm" onClick={() => void approve(draft)}>
                    Approve into bank
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </div>
  );
}
