"use client";

import { CheckIcon, SearchIcon, ShieldAlertIcon, UsersIcon, XIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { RecordSyncChip } from "@/components/data-table/sync-chip";
import { StatusBadge } from "@/components/detail-page/status-badge";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { DatePicker } from "@/components/forms";
import { validateMarkWindow, type AttendanceStatus } from "@/lib/attendance";
import { addDaysCivil, isValidCivilDate, type CivilDate } from "@/lib/dates";
import { AppError, applyActionError } from "@/lib/errors";
import { useQueryState } from "nuqs";

import { approveLeave } from "@/features/attendance/actions";
import {
  useAttendanceScope,
  useAttendanceSettings,
  useSheetWithEntries,
  useTeacherRoster,
  useToday,
} from "@/features/attendance/hooks";
import { enqueueMarkSheet } from "@/features/attendance/mutations.offline";
import {
  buildMarkSheetArgs,
  countStatuses,
  hasRegisterChanges,
  type RecordedEntry,
  type RosterMember,
} from "@/features/attendance/register-core";
import { RegisterGrid } from "@/features/attendance/components/register-grid";
import { useSyncStatus } from "@/offline/use-sync";

/**
 * Staff (teacher) attendance register (07 §5.2): the identical exception
 * mechanism with ONE institute-wide sheet per day (`sheet_type='teacher'`,
 * natural key `(institute_id, attendance_date)`). Admin marks (matrix row 6:
 * receptionist is students-only; 07 §5.2 resolves the ambiguity); teachers
 * see it read-only with their own leave state. Pending leave requests carry
 * the `approval_status` seam — Approve/Reject are ONLINE Server Actions
 * (`attendance:approve`).
 */

const EMPTY_RECORDED: ReadonlyMap<string, RecordedEntry> = new Map();

export function StaffRegister() {
  const scope = useAttendanceScope();
  const db = scope?.db;
  const settings = useAttendanceSettings(db);
  const today = useToday(settings.timeZone);
  const confirm = useConfirm();
  const { engine } = useSyncStatus();

  const [dateParam, setDateParam] = useQueryState("date", { defaultValue: today });
  const date: CivilDate = isValidCivilDate(dateParam) ? dateParam : today;

  const roster = useTeacherRoster(db);
  const sheetData = useSheetWithEntries(db, "teacher", null, date);

  const [overrides, setOverrides] = React.useState<Map<string, AttendanceStatus>>(
    new Map(),
  );
  const [remarks, setRemarks] = React.useState<Map<string, string | null>>(new Map());
  const [filter, setFilter] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [resolving, setResolving] = React.useState<string | null>(null);

  // Fresh marking state per day (adjust-state-during-render pattern).
  const [lastDate, setLastDate] = React.useState(date);
  if (lastDate !== date) {
    setLastDate(date);
    setOverrides(new Map());
    setRemarks(new Map());
  }

  const recorded = sheetData?.recorded ?? EMPTY_RECORDED;
  const isAdmin = scope?.role === "admin";
  const counts = countStatuses(roster ?? [], recorded, overrides);
  const dirty = hasRegisterChanges(roster ?? [], recorded, overrides) || remarks.size > 0;
  const sheetExists = sheetData !== undefined && sheetData.sheet !== null;
  const canSave =
    isAdmin && !saving && db !== undefined && roster !== undefined &&
    (dirty || !sheetExists);

  const pendingLeaves = React.useMemo(
    () =>
      (roster ?? []).flatMap((member) => {
        const entry = recorded.get(member.subjectId);
        return entry !== undefined &&
          entry.status === "leave" &&
          entry.approvalStatus === "pending"
          ? [{ member, entry }]
          : [];
      }),
    [roster, recorded],
  );

  const save = async () => {
    if (!canSave || db === undefined || roster === undefined) return;
    const window = validateMarkWindow({
      date,
      captureMs: Date.now(),
      timeZone: settings.timeZone,
      backdateLimitDays: settings.backdateLimitDays,
      isAdmin,
    });
    if (!window.ok) {
      toast.error(window.message);
      return;
    }
    setSaving(true);
    try {
      const args = buildMarkSheetArgs({
        sheetType: "teacher",
        sheetId: sheetData?.sheet?.id,
        date,
        roster,
        recorded,
        overrides,
        remarks,
      });
      await enqueueMarkSheet(db, args);
      setOverrides(new Map());
      setRemarks(new Map());
      toast.success("Staff attendance saved.", {
        description: "Saved on this device — will sync automatically.",
      });
    } catch (error) {
      toast.error(
        error instanceof AppError ? error.message : "Could not save attendance.",
      );
    } finally {
      setSaving(false);
    }
  };

  const resolveLeave = async (
    member: RosterMember,
    entry: RecordedEntry,
    decision: "approved" | "rejected",
  ) => {
    const confirmed = await confirm({
      title: `${decision === "approved" ? "Approve" : "Reject"} leave for ${member.name}?`,
      description:
        decision === "approved"
          ? "The leave becomes excused and is removed from the attendance denominator."
          : "The request is rejected; the day stays a leave mark pending correction.",
      confirmLabel: decision === "approved" ? "Approve leave" : "Reject request",
      destructive: decision === "rejected",
    });
    if (!confirmed) return;
    setResolving(entry.entryId);
    try {
      const result = await approveLeave({ entryId: entry.entryId, decision });
      if (result.ok) {
        toast.success(
          `Leave ${decision} for ${member.name}. The change syncs to all devices.`,
        );
      } else {
        const sink = { setError: () => undefined };
        const presentation = applyActionError(sink, result.error.error);
        toast.error(
          presentation.kind === "retryable"
            ? `${presentation.message} — try again once online.`
            : result.error.error.message,
        );
      }
    } finally {
      setResolving(null);
    }
  };

  if (scope === undefined) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-9 w-full max-w-md" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (scope.role === "receptionist") {
    return (
      <EmptyState
        icon={ShieldAlertIcon}
        title="Admins only"
        description="Receptionists mark student attendance; staff attendance is marked by admins."
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <DatePicker
          value={date}
          onValueChange={(value) => {
            if (value !== undefined) void setDateParam(value);
          }}
          {...(isAdmin
            ? {}
            : { fromDate: addDaysCivil(today, -settings.backdateLimitDays) })}
          toDate={today}
          className="w-44"
        />
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Search staff…"
            className="w-56 ps-8"
            aria-label="Search staff"
          />
        </div>
        <div className="ms-auto flex items-center gap-2">
          {isAdmin ? (
            <Button type="button" onClick={() => void save()} disabled={!canSave}>
              {saving ? "Saving…" : sheetExists ? "Save changes" : "Save attendance"}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant="secondary">
          {roster === undefined ? "…" : `${roster.length} staff`}
        </Badge>
        <span className="text-muted-foreground">
          {counts.absent} absent · {counts.late} late · {counts.leave} leave
        </span>
        {sheetData?.sheet !== null && sheetData?.sheet !== undefined ? (
          <RecordSyncChip entityId={sheetData.sheet.id} row={sheetData.sheet} />
        ) : sheetData !== undefined ? (
          <Badge variant="outline" className="text-muted-foreground">
            Not marked yet
          </Badge>
        ) : null}
      </div>

      {/* ---- pending leave approvals (admin, online-only SA) --------------- */}
      {isAdmin && pendingLeaves.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-lg border border-status-leave/40 bg-status-leave/5 p-3">
          <p className="text-sm font-medium">
            Leave requests awaiting approval ({pendingLeaves.length})
          </p>
          {pendingLeaves.map(({ member, entry }) => (
            <div key={entry.entryId} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{member.name}</span>
              <StatusBadge status="leave" label="Leave requested" />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={resolving === entry.entryId || !engine.online}
                title={engine.online ? undefined : "Requires connection"}
                onClick={() => void resolveLeave(member, entry, "approved")}
              >
                <CheckIcon /> Approve
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={resolving === entry.entryId || !engine.online}
                title={engine.online ? undefined : "Requires connection"}
                onClick={() => void resolveLeave(member, entry, "rejected")}
              >
                <XIcon /> Reject
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      <RegisterGrid
        roster={roster}
        recorded={recorded}
        overrides={overrides}
        remarks={remarks}
        onSetStatus={(subjectId, status) => {
          if (!isAdmin) return;
          setOverrides((prev) => new Map(prev).set(subjectId, status));
        }}
        onSetRemark={(subjectId, remark) => {
          if (!isAdmin) return;
          setRemarks((prev) => new Map(prev).set(subjectId, remark));
        }}
        filter={filter}
        disabled={!isAdmin}
        rowBadge={(member, entry) =>
          entry?.approvalStatus === "pending" ? (
            <Badge variant="outline" className="text-status-leave">
              Approval pending
            </Badge>
          ) : entry?.approvalStatus === "approved" ? (
            <Badge variant="outline" className="text-status-present">
              Leave approved
            </Badge>
          ) : entry?.approvalStatus === "rejected" ? (
            <Badge variant="outline" className="text-status-absent">
              Leave rejected
            </Badge>
          ) : null
        }
        emptyState={
          <EmptyState
            icon={UsersIcon}
            title="No active staff"
            description="Add teachers to mark staff attendance."
          />
        }
      />
    </div>
  );
}
