"use client";

import { ClipboardListIcon, SearchIcon } from "lucide-react";
import { useQueryState } from "nuqs";
import * as React from "react";
import { toast } from "sonner";

import { EmptyState } from "@/components/states/empty-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ComboBox } from "@/components/forms";
import { asCivilDate, formatCivil, isValidCivilDate, todayInZone } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { usePermission } from "@/hooks/use-permission";
import {
  buildEnterMarksArgs,
  entryProgress,
  type DraftCell,
} from "@/features/marks/grid-core";
import {
  useEnterableTests,
  useGridCells,
  useMarksRoster,
  useMarksScope,
} from "@/features/marks/hooks";
import { enqueueEnterMarks } from "@/features/marks/mutations.offline";
import { MarksGrid } from "@/features/marks/components/marks-grid";

/**
 * `/marks` (08 §6.3) — pick session → test → THE GRID. Fully offline: tests,
 * roster and cells render from the Dexie mirror; ONE Save = ONE
 * `marks.enterMarks` mutation batching every dirty cell (row-blur schedules
 * a debounced autosave of the same batch). Session + test live in the URL
 * (`?session=&test=`) so the session matrix deep-links here.
 */

const AUTOSAVE_DELAY_MS = 2_500;

export function MarksScreen() {
  const scope = useMarksScope();
  const db = scope?.db;
  const canWrite = usePermission("marks:update");

  const tests = useEnterableTests(scope);
  const [sessionParam, setSessionParam] = useQueryState("session");
  const [testParam, setTestParam] = useQueryState("test");

  const sessions = React.useMemo(() => {
    if (tests === undefined) return undefined;
    const map = new Map<string, { id: string; name: string; status: string }>();
    for (const option of tests) {
      map.set(option.sessionId, {
        id: option.sessionId,
        name: option.sessionName,
        status: option.sessionStatus,
      });
    }
    return [...map.values()];
  }, [tests]);

  const selectedSessionId =
    sessionParam !== null && sessions?.some((s) => s.id === sessionParam) === true
      ? sessionParam
      : (sessions?.[0]?.id ?? undefined);
  const sessionTests = React.useMemo(
    () => tests?.filter((option) => option.sessionId === selectedSessionId),
    [tests, selectedSessionId],
  );
  const selected =
    sessionTests?.find((option) => option.test.id === testParam) ??
    sessionTests?.[0];
  const test = selected?.test ?? null;

  const roster = useMarksRoster(db, test);
  const cells = useGridCells(db, test);

  const [drafts, setDrafts] = React.useState<Map<string, DraftCell>>(new Map());
  const [filter, setFilter] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const autosaveTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // Fresh drafts whenever the grid targets a different test.
  const gridKey = test?.id ?? "";
  const [lastKey, setLastKey] = React.useState(gridKey);
  if (lastKey !== gridKey) {
    setLastKey(gridKey);
    setDrafts(new Map());
  }

  const recorded = React.useMemo(
    () => cells?.recorded ?? new Map<string, never>(),
    [cells],
  );
  const sessionPublished = selected?.sessionStatus === "published";

  const timeZone = "Asia/Karachi";
  const today = todayInZone(timeZone);
  const notConductedYet =
    test !== null && isValidCivilDate(test.testDate) && test.testDate > today;
  const readOnly = !canWrite || saving || notConductedYet;

  const save = React.useCallback(async () => {
    if (autosaveTimer.current !== null) {
      clearTimeout(autosaveTimer.current);
      autosaveTimer.current = null;
    }
    if (db === undefined || test === null || roster === undefined) return;
    const args = buildEnterMarksArgs({ test, roster, recorded, drafts });
    if (args === null) return;
    setSaving(true);
    try {
      await enqueueEnterMarks(db, args);
      setDrafts(new Map());
      toast.success(`Saved ${args.entries.length} mark(s).`, {
        description: "Saved on this device — will sync automatically.",
      });
    } catch (error) {
      toast.error(error instanceof AppError ? error.message : "Could not save marks.");
    } finally {
      setSaving(false);
    }
  }, [db, test, roster, recorded, drafts]);

  const saveRef = React.useRef(save);
  React.useEffect(() => {
    saveRef.current = save;
  }, [save]);

  /** Row-blur autosave: debounce, then flush the whole dirty batch. */
  const scheduleAutosave = React.useCallback(() => {
    if (autosaveTimer.current !== null) clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      autosaveTimer.current = null;
      void saveRef.current();
    }, AUTOSAVE_DELAY_MS);
  }, []);
  React.useEffect(
    () => () => {
      if (autosaveTimer.current !== null) clearTimeout(autosaveTimer.current);
    },
    [],
  );

  // ⌘S / Ctrl+S saves (UI doctrine).
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (scope === undefined || tests === undefined || sessions === undefined) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-9 w-full max-w-xl" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (tests.length === 0) {
    return (
      <EmptyState
        icon={ClipboardListIcon}
        title={scope.role === "teacher" ? "No tests assigned" : "No tests yet"}
        description={
          scope.role === "teacher"
            ? "Marks entry opens once a test is scheduled for one of your assigned groups."
            : "Schedule tests in a test session first — then enter marks here."
        }
      />
    );
  }

  const dirtyCount = [...drafts.entries()].filter(([studentId, draft]) => {
    const rec = recorded.get(studentId);
    return (
      rec === undefined ||
      rec.obtainedMarks !== draft.obtainedMarks ||
      rec.isAbsent !== draft.isAbsent
    );
  }).length;
  const progress =
    roster === undefined ? null : entryProgress(roster, recorded, drafts);

  return (
    <div className="flex flex-col gap-4">
      {/* ---- pickers -------------------------------------------------------- */}
      <div className="flex flex-wrap items-center gap-2">
        <ComboBox
          options={sessions.map((session) => ({
            value: session.id,
            label: session.name,
          }))}
          value={selectedSessionId}
          onValueChange={(value) => {
            if (value !== undefined) {
              void setSessionParam(value);
              void setTestParam(null);
            }
          }}
          placeholder="Pick a session"
          searchPlaceholder="Search sessions…"
          className="w-60"
        />
        <ComboBox
          options={(sessionTests ?? []).map((option) => ({
            value: option.test.id,
            label: `${option.subjectName} — ${option.groupLabel}`,
          }))}
          value={selected?.test.id}
          onValueChange={(value) => {
            if (value !== undefined) void setTestParam(value);
          }}
          placeholder="Pick a test"
          searchPlaceholder="Search tests…"
          className="w-72"
        />
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Search students…"
            className="w-52 ps-8"
            aria-label="Search students"
          />
        </div>
        <div className="ms-auto">
          <Button
            type="button"
            onClick={() => void save()}
            disabled={readOnly || dirtyCount === 0}
          >
            {saving
              ? "Saving…"
              : dirtyCount > 0
                ? `Save ${dirtyCount} change(s)`
                : "Saved"}
          </Button>
        </div>
      </div>

      {/* ---- test header ---------------------------------------------------- */}
      {test !== null && selected !== undefined ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="secondary">
            {selected.subjectName} · {selected.groupLabel}
          </Badge>
          <span className="text-muted-foreground">
            {isValidCivilDate(test.testDate)
              ? formatCivil(test.testDate, "medium")
              : test.testDate}
            {" · "}total {test.totalMarks}
            {test.passingMarks === null ? "" : ` · passing ${test.passingMarks}`}
          </span>
          {progress !== null ? (
            <Badge variant="outline">
              {progress.entered}/{progress.total} entered
            </Badge>
          ) : null}
          {sessionPublished ? (
            <Badge variant="outline" className="text-status-held">
              Results published — edits mark the session “under correction”
            </Badge>
          ) : null}
        </div>
      ) : null}

      {notConductedYet && test !== null && isValidCivilDate(test.testDate) ? (
        <Alert>
          <AlertTitle>Test not conducted yet</AlertTitle>
          <AlertDescription>
            Marks entry opens on {formatCivil(asCivilDate(test.testDate), "long")}.
          </AlertDescription>
        </Alert>
      ) : null}

      {/* ---- the grid ------------------------------------------------------- */}
      {test !== null ? (
        <MarksGrid
          test={test}
          roster={roster}
          recorded={recorded}
          rowsByEntryId={cells?.rowsByEntryId ?? new Map()}
          drafts={drafts}
          onDraft={(studentId, draft) =>
            setDrafts((prev) => {
              const next = new Map(prev);
              if (draft === undefined) next.delete(studentId);
              else next.set(studentId, draft);
              return next;
            })
          }
          onRowBlur={scheduleAutosave}
          readOnly={readOnly}
          filter={filter}
          emptyState={
            <EmptyState
              icon={ClipboardListIcon}
              title="No students in this group"
              description="No active enrollments take this subject in the test's class/section/batch."
            />
          }
        />
      ) : null}
    </div>
  );
}
