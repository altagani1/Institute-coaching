"use client";

import * as React from "react";

import { RecordSyncChip } from "@/components/data-table/sync-chip";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import type { MirrorRow } from "@/offline/db";
import {
  effectiveCell,
  parseMarkInput,
  type DraftCell,
  type GridTest,
  type MarksRosterRow,
  type RecordedCell,
} from "@/features/marks/grid-core";

/**
 * THE MARKS GRID (08 §6.3) — keyboard-first single-column entry:
 *
 * - type digits → marks; type `a` (or click ABS) → absent toggle;
 * - **Enter advances down**, Tab moves across, Shift+Enter goes up;
 * - clearing the box drops the local draft (recorded cells cannot be
 *   un-entered — corrections overwrite, sync spec §6);
 * - per-cell sync chips ride the mirror rows' `_pending` markers;
 * - leaving a row notifies the parent (debounced autosave batches all dirty
 *   cells into ONE `marks.enterMarks` mutation — never one per cell).
 */

export interface MarksGridProps {
  test: GridTest;
  roster: readonly MarksRosterRow[] | undefined;
  recorded: ReadonlyMap<string, RecordedCell>;
  rowsByEntryId: ReadonlyMap<string, MirrorRow>;
  drafts: ReadonlyMap<string, DraftCell>;
  onDraft: (studentId: string, draft: DraftCell | undefined) => void;
  /** Fires when focus leaves a marks input — the autosave scheduling hook. */
  onRowBlur: () => void;
  readOnly: boolean;
  filter: string;
  emptyState: React.ReactNode;
}

export function MarksGrid({
  test,
  roster,
  recorded,
  rowsByEntryId,
  drafts,
  onDraft,
  onRowBlur,
  readOnly,
  filter,
  emptyState,
}: MarksGridProps) {
  const inputRefs = React.useRef(new Map<string, HTMLInputElement>());

  const visible = React.useMemo(() => {
    if (roster === undefined) return undefined;
    const needle = filter.trim().toLowerCase();
    if (needle === "") return roster;
    return roster.filter(
      (row) =>
        row.name.toLowerCase().includes(needle) ||
        (row.rollNo ?? "").toLowerCase().includes(needle),
    );
  }, [roster, filter]);

  const focusRelative = React.useCallback(
    (studentId: string, delta: number) => {
      if (visible === undefined) return;
      const index = visible.findIndex((row) => row.studentId === studentId);
      const next = visible[index + delta];
      if (next !== undefined) {
        const input = inputRefs.current.get(next.studentId);
        input?.focus();
        input?.select();
      }
    },
    [visible],
  );

  if (visible === undefined) return null;
  if (visible.length === 0) return <>{emptyState}</>;

  return (
    <div className="rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-16">Roll</TableHead>
            <TableHead>Student</TableHead>
            <TableHead className="w-36">
              Marks <span className="text-muted-foreground">/ {test.totalMarks}</span>
            </TableHead>
            <TableHead className="w-20">Absent</TableHead>
            <TableHead className="w-28">
              <span className="sr-only">Sync status</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {visible.map((row) => {
            const cell = recorded.get(row.studentId);
            return (
            <GridRow
              key={row.studentId}
              row={row}
              test={test}
              recorded={cell}
              mirrorRow={
                cell === undefined ? undefined : rowsByEntryId.get(cell.entryId)
              }
              draft={drafts.get(row.studentId)}
              onDraft={onDraft}
              onRowBlur={onRowBlur}
              readOnly={readOnly}
              registerInput={(id, el) => {
                if (el === null) inputRefs.current.delete(id);
                else inputRefs.current.set(id, el);
              }}
              focusRelative={focusRelative}
            />
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

/* -------------------------------------------------------------------------- */

function displayText(cell: DraftCell | undefined): string {
  if (cell === undefined) return "";
  if (cell.isAbsent) return "a";
  return String(cell.obtainedMarks ?? "");
}

function GridRow({
  row,
  test,
  recorded,
  mirrorRow,
  draft,
  onDraft,
  onRowBlur,
  readOnly,
  registerInput,
  focusRelative,
}: {
  row: MarksRosterRow;
  test: GridTest;
  recorded: RecordedCell | undefined;
  mirrorRow: MirrorRow | undefined;
  draft: DraftCell | undefined;
  onDraft: (studentId: string, draft: DraftCell | undefined) => void;
  onRowBlur: () => void;
  readOnly: boolean;
  registerInput: (studentId: string, el: HTMLInputElement | null) => void;
  focusRelative: (studentId: string, delta: number) => void;
}) {
  const cell = effectiveCell(recorded, draft);
  const [text, setText] = React.useState(() => displayText(cell));
  const [invalid, setInvalid] = React.useState<string | null>(null);
  const [focused, setFocused] = React.useState(false);

  // Adopt external changes (pull upserts, save resets) while not editing
  // (React's sanctioned adjust-state-during-render pattern).
  const externalText = displayText(cell);
  const [lastExternal, setLastExternal] = React.useState(externalText);
  if (externalText !== lastExternal) {
    setLastExternal(externalText);
    if (!focused) {
      setText(externalText);
      setInvalid(null);
    }
  }

  const applyText = (value: string) => {
    setText(value);
    const parsed = parseMarkInput(value, test.totalMarks);
    if (parsed.kind === "invalid") {
      setInvalid(parsed.message);
      return;
    }
    setInvalid(null);
    if (parsed.kind === "empty") {
      onDraft(row.studentId, undefined);
    } else if (parsed.kind === "absent") {
      onDraft(row.studentId, { obtainedMarks: null, isAbsent: true });
    } else {
      onDraft(row.studentId, { obtainedMarks: parsed.value, isAbsent: false });
    }
  };

  const toggleAbsent = () => {
    if (readOnly) return;
    if (cell?.isAbsent === true) {
      const fallback = recorded !== undefined && !recorded.isAbsent
        ? { obtainedMarks: recorded.obtainedMarks, isAbsent: false }
        : undefined;
      onDraft(row.studentId, fallback);
      setText(fallback === undefined ? "" : String(fallback.obtainedMarks ?? ""));
    } else {
      onDraft(row.studentId, { obtainedMarks: null, isAbsent: true });
      setText("a");
    }
    setInvalid(null);
  };

  const isAbsent = cell?.isAbsent === true;
  const dirty =
    draft !== undefined &&
    (recorded === undefined ||
      recorded.obtainedMarks !== draft.obtainedMarks ||
      recorded.isAbsent !== draft.isAbsent);

  return (
    <TableRow className={cn(dirty && "bg-primary/5")}>
      <TableCell className="text-muted-foreground">{row.rollNo ?? "—"}</TableCell>
      <TableCell className="font-medium">{row.name}</TableCell>
      <TableCell>
        <Input
          ref={(el) => registerInput(row.studentId, el)}
          value={isAbsent ? "ABS" : text}
          disabled={readOnly}
          inputMode="numeric"
          aria-label={`Marks for ${row.name}`}
          aria-invalid={invalid !== null}
          title={invalid ?? undefined}
          className={cn(
            "h-8 w-24 text-right tabular-nums",
            invalid !== null && "border-destructive",
            isAbsent && "text-muted-foreground",
          )}
          onFocus={(event) => {
            setFocused(true);
            event.currentTarget.select();
          }}
          onBlur={() => {
            setFocused(false);
            // Normalize the box back to the effective value (invalid text
            // never persists past the row).
            setText(displayText(effectiveCell(recorded, draft)));
            setInvalid(null);
            onRowBlur();
          }}
          onChange={(event) => {
            if (isAbsent) {
              // Typing over "ABS" starts a fresh value.
              const typed = event.target.value.replace(/ABS/i, "");
              applyText(typed);
              return;
            }
            applyText(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              focusRelative(row.studentId, event.shiftKey ? -1 : 1);
            } else if (event.key.toLowerCase() === "a") {
              event.preventDefault();
              toggleAbsent();
            }
          }}
        />
      </TableCell>
      <TableCell>
        <Button
          type="button"
          variant={isAbsent ? "destructive" : "outline"}
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={readOnly}
          aria-pressed={isAbsent}
          onClick={toggleAbsent}
        >
          ABS
        </Button>
      </TableCell>
      <TableCell>
        {dirty ? (
          <span className="text-xs text-muted-foreground">Unsaved</span>
        ) : recorded !== undefined ? (
          <RecordSyncChip entityId={recorded.entryId} row={mirrorRow} />
        ) : null}
      </TableCell>
    </TableRow>
  );
}
