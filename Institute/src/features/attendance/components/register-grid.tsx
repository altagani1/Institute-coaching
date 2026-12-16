"use client";

import { MessageSquareTextIcon, MoreHorizontalIcon } from "lucide-react";
import * as React from "react";

import { StatusBadge } from "@/components/detail-page/status-badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ATTENDANCE_STATUSES, type AttendanceStatus } from "@/lib/attendance";
import { cn } from "@/lib/utils";
import {
  cycleStatus,
  effectiveStatus,
  type RecordedEntry,
  type RosterMember,
} from "@/features/attendance/register-core";

/**
 * The marking grid shared by the student and staff registers (07 §5.2 UI
 * rules): large touch targets, tap/click a row to CYCLE
 * present→absent→late→leave, one-tap status buttons, `half_day` + remarks in
 * the row's overflow menu, absent rows tinted via status tokens.
 *
 * Keyboard (UI doctrine): ↑/↓ move the focused row, P/A/L/E/H set its
 * status, Enter/Space cycles. `/` (search) and ⌘S (save) live on the screen.
 */

const KEY_TO_STATUS: Record<string, AttendanceStatus> = {
  p: "present",
  a: "absent",
  l: "late",
  e: "leave",
  h: "half_day",
};

const STATUS_SHORT: Record<AttendanceStatus, string> = {
  present: "P",
  absent: "A",
  late: "L",
  leave: "E",
  half_day: "H",
};

/** Token-only styling (06 §3.2: semantic utilities, dark-mode for free). */
const STATUS_ACTIVE_CLASS: Record<AttendanceStatus, string> = {
  present: "bg-status-present/20 text-status-present border-status-present",
  absent: "bg-status-absent/20 text-status-absent border-status-absent",
  late: "bg-status-late/20 text-status-late border-status-late",
  leave: "bg-status-leave/20 text-status-leave border-status-leave",
  half_day: "bg-status-half-day/20 text-status-half-day border-status-half-day",
};

export interface RegisterGridProps {
  /** `undefined` = loading → skeleton rows. */
  roster: readonly RosterMember[] | undefined;
  recorded: ReadonlyMap<string, RecordedEntry>;
  overrides: ReadonlyMap<string, AttendanceStatus>;
  remarks: ReadonlyMap<string, string | null>;
  onSetStatus: (subjectId: string, status: AttendanceStatus) => void;
  onSetRemark: (subjectId: string, remark: string | null) => void;
  /** Local instant search filter (name / roll no). */
  filter?: string;
  disabled?: boolean;
  /** Extra badge per row (staff register: leave-approval state). */
  rowBadge?: (member: RosterMember, entry: RecordedEntry | undefined) => React.ReactNode;
  emptyState?: React.ReactNode;
}

export function RegisterGrid({
  roster,
  recorded,
  overrides,
  remarks,
  onSetStatus,
  onSetRemark,
  filter = "",
  disabled = false,
  rowBadge,
  emptyState,
}: RegisterGridProps) {
  const [focusIndex, setFocusIndex] = React.useState(0);
  const [remarkFor, setRemarkFor] = React.useState<RosterMember | null>(null);
  const [remarkDraft, setRemarkDraft] = React.useState("");
  const containerRef = React.useRef<HTMLDivElement | null>(null);

  const needle = filter.trim().toLowerCase();
  const visible = React.useMemo(
    () =>
      (roster ?? []).filter(
        (member) =>
          needle === "" ||
          member.name.toLowerCase().includes(needle) ||
          (member.rollNo ?? "").toLowerCase().includes(needle),
      ),
    [roster, needle],
  );

  const clampedFocus = Math.min(focusIndex, Math.max(0, visible.length - 1));

  const openRemark = React.useCallback(
    (member: RosterMember) => {
      setRemarkDraft(
        remarks.get(member.subjectId) ??
          recorded.get(member.subjectId)?.remarks ??
          "",
      );
      setRemarkFor(member);
    },
    [remarks, recorded],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || visible.length === 0) return;
    const member = visible[clampedFocus];
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setFocusIndex(Math.min(clampedFocus + 1, visible.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setFocusIndex(Math.max(clampedFocus - 1, 0));
    } else if (member !== undefined && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      onSetStatus(
        member.subjectId,
        cycleStatus(effectiveStatus(member.subjectId, recorded, overrides)),
      );
    } else if (member !== undefined) {
      const status = KEY_TO_STATUS[event.key.toLowerCase()];
      if (status !== undefined && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        onSetStatus(member.subjectId, status);
      }
    }
  };

  React.useEffect(() => {
    containerRef.current
      ?.querySelector(`[data-row-index="${clampedFocus}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [clampedFocus]);

  if (roster === undefined) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-14 w-full" />
        ))}
      </div>
    );
  }
  if (roster.length === 0) {
    return <>{emptyState ?? null}</>;
  }

  return (
    <>
      <div
        ref={containerRef}
        role="listbox"
        aria-label="Attendance register"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className="flex flex-col gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded-lg"
      >
        {visible.map((member, index) => {
          const entry = recorded.get(member.subjectId);
          const status = effectiveStatus(member.subjectId, recorded, overrides);
          const remark =
            remarks.get(member.subjectId) ?? entry?.remarks ?? null;
          return (
            <div
              key={member.subjectId}
              data-row-index={index}
              role="option"
              tabIndex={-1}
              aria-selected={index === clampedFocus}
              onClick={() => setFocusIndex(index)}
              onKeyDown={() => undefined /* keys handled by the listbox */}
              className={cn(
                "flex min-h-14 items-center gap-3 rounded-lg border px-3 py-2",
                status === "absent" && "bg-status-absent/10 border-status-absent/30",
                status === "late" && "bg-status-late/10",
                status === "leave" && "bg-status-leave/10",
                status === "half_day" && "bg-status-half-day/10",
                index === clampedFocus && "ring-2 ring-ring/40",
              )}
            >
              <button
                type="button"
                disabled={disabled}
                onClick={() =>
                  onSetStatus(member.subjectId, cycleStatus(status))
                }
                className="flex min-w-0 flex-1 items-center gap-3 text-start"
                aria-label={`${member.name}: ${status} — tap to change`}
              >
                <span className="w-10 shrink-0 text-sm tabular-nums text-muted-foreground">
                  {member.rollNo ?? "—"}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{member.name}</span>
                  {remark !== null && remark !== "" ? (
                    <span className="truncate text-xs text-muted-foreground">
                      <MessageSquareTextIcon
                        aria-hidden="true"
                        className="me-1 inline size-3"
                      />
                      {remark}
                    </span>
                  ) : null}
                </span>
                {rowBadge?.(member, entry)}
              </button>

              <div className="flex shrink-0 items-center gap-1" aria-hidden={disabled}>
                {ATTENDANCE_STATUSES.filter((s) => s !== "half_day").map(
                  (option) => (
                    <Button
                      key={option}
                      type="button"
                      size="icon-sm"
                      variant="outline"
                      disabled={disabled}
                      aria-label={`Mark ${member.name} ${option}`}
                      aria-pressed={status === option}
                      onClick={() => onSetStatus(member.subjectId, option)}
                      className={cn(
                        "font-semibold",
                        status === option && STATUS_ACTIVE_CLASS[option],
                      )}
                    >
                      {STATUS_SHORT[option]}
                    </Button>
                  ),
                )}
                {status === "half_day" ? (
                  <StatusBadge status="half_day" />
                ) : null}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      disabled={disabled}
                      aria-label={`More options for ${member.name}`}
                    >
                      <MoreHorizontalIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onSelect={() => onSetStatus(member.subjectId, "half_day")}
                    >
                      Mark half day
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => openRemark(member)}>
                      {remark ? "Edit remark…" : "Add remark…"}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          );
        })}
        {visible.length === 0 ? (
          <p className="px-3 py-8 text-center text-sm text-muted-foreground">
            No one matches “{filter}”.
          </p>
        ) : null}
      </div>

      <Dialog
        open={remarkFor !== null}
        onOpenChange={(open) => {
          if (!open) setRemarkFor(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Remark for {remarkFor?.name}</DialogTitle>
            <DialogDescription>
              Saved with the attendance entry (e.g. “Arrived 09:20”).
            </DialogDescription>
          </DialogHeader>
          <Input
            value={remarkDraft}
            onChange={(event) => setRemarkDraft(event.target.value)}
            maxLength={500}
            placeholder="Remark"
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setRemarkFor(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (remarkFor !== null) {
                  const trimmed = remarkDraft.trim();
                  onSetRemark(remarkFor.subjectId, trimmed === "" ? null : trimmed);
                }
                setRemarkFor(null);
              }}
            >
              Save remark
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
