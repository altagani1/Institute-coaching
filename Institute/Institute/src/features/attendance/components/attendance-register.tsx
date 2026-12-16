"use client";

import {
  CalendarRangeIcon,
  CheckCheckIcon,
  CopyIcon,
  SearchIcon,
  UsersIcon,
} from "lucide-react";
import Link from "next/link";
import { useQueryState } from "nuqs";
import * as React from "react";
import { toast } from "sonner";

import { RecordSyncChip } from "@/components/data-table/sync-chip";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ComboBox, DatePicker } from "@/components/forms";
import { validateMarkWindow, type AttendanceStatus } from "@/lib/attendance";
import { addDaysCivil, formatCivil, isValidCivilDate, type CivilDate } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import {
  parseGroupKey,
  useAttendanceScope,
  useAttendanceSettings,
  useMarkableGroups,
  useSheetWithEntries,
  useStudentRoster,
  useToday,
  useYesterdayRecorded,
} from "@/features/attendance/hooks";
import { enqueueMarkSheet } from "@/features/attendance/mutations.offline";
import {
  buildMarkSheetArgs,
  copyExceptionOverrides,
  countStatuses,
  hasRegisterChanges,
} from "@/features/attendance/register-core";
import { RegisterGrid } from "@/features/attendance/components/register-grid";

/**
 * THE REGISTER (07 §5.2) — the daily-driver screen. Fully offline: the
 * roster and sheet render from the Dexie mirror instantly; ONE Save = ONE
 * `attendance.markSheet` mutation (exceptions + explicit present overrides);
 * saving again edits the same sheet (natural-key upsert). Date + group live
 * in the URL (`?date=&group=`, nuqs) so the summary calendar deep-links here.
 */

export function AttendanceRegister() {
  const scope = useAttendanceScope();
  const db = scope?.db;
  const settings = useAttendanceSettings(db);
  const today = useToday(settings.timeZone);

  const [dateParam, setDateParam] = useQueryState("date", { defaultValue: today });
  const [groupParam, setGroupParam] = useQueryState("group");
  const date: CivilDate = isValidCivilDate(dateParam) ? dateParam : today;

  const groups = useMarkableGroups(scope);
  const selectedKey =
    groupParam !== null && groups?.some((g) => g.key === groupParam) === true
      ? groupParam
      : (groups?.[0]?.key ?? undefined);
  const triple = parseGroupKey(selectedKey);

  const sheetData = useSheetWithEntries(db, "student", triple, date);
  const roster = useStudentRoster(db, triple, date);
  const yesterdayRecorded = useYesterdayRecorded(db, "student", triple, date);

  const [overrides, setOverrides] = React.useState<Map<string, AttendanceStatus>>(
    new Map(),
  );
  const [remarks, setRemarks] = React.useState<Map<string, string | null>>(new Map());
  const [filter, setFilter] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const searchRef = React.useRef<HTMLInputElement | null>(null);

  // Fresh marking state whenever the register targets a different sheet
  // (React's sanctioned adjust-state-during-render pattern).
  const registerKey = `${selectedKey ?? ""}|${date}`;
  const [lastKey, setLastKey] = React.useState(registerKey);
  if (lastKey !== registerKey) {
    setLastKey(registerKey);
    setOverrides(new Map());
    setRemarks(new Map());
  }

  const recorded = React.useMemo(
    () => sheetData?.recorded ?? new Map<string, never>(),
    [sheetData],
  );
  const counts = countStatuses(roster ?? [], recorded, overrides);
  const dirty = hasRegisterChanges(roster ?? [], recorded, overrides) || remarks.size > 0;
  const sheetExists = sheetData !== undefined && sheetData.sheet !== null;
  const canSave =
    !saving &&
    db !== undefined &&
    triple !== null &&
    roster !== undefined &&
    (dirty || !sheetExists);

  const setStatus = React.useCallback((subjectId: string, status: AttendanceStatus) => {
    setOverrides((prev) => new Map(prev).set(subjectId, status));
  }, []);
  const setRemark = React.useCallback((subjectId: string, remark: string | null) => {
    setRemarks((prev) => new Map(prev).set(subjectId, remark));
  }, []);

  const save = React.useCallback(async () => {
    if (!canSave || db === undefined || triple === null || roster === undefined) return;
    const window = validateMarkWindow({
      date,
      captureMs: Date.now(),
      timeZone: settings.timeZone,
      backdateLimitDays: settings.backdateLimitDays,
      isAdmin: scope?.role === "admin",
    });
    if (!window.ok) {
      toast.error(window.message);
      return;
    }
    setSaving(true);
    try {
      const args = buildMarkSheetArgs({
        sheetType: "student",
        sheetId: sheetData?.sheet?.id,
        classId: triple.classId,
        sectionId: triple.sectionId,
        batchId: triple.batchId,
        date,
        roster,
        recorded,
        overrides,
        remarks,
      });
      await enqueueMarkSheet(db, args);
      setOverrides(new Map());
      setRemarks(new Map());
      toast.success(
        `Attendance saved — ${counts.absent} absent, ${counts.late} late, ${counts.leave} on leave.`,
        { description: "Saved on this device — will sync automatically." },
      );
    } catch (error) {
      toast.error(
        error instanceof AppError ? error.message : "Could not save attendance.",
      );
    } finally {
      setSaving(false);
    }
  }, [
    canSave,
    db,
    triple,
    roster,
    date,
    settings,
    scope,
    sheetData,
    recorded,
    overrides,
    remarks,
    counts,
  ]);

  // ⌘S / Ctrl+S saves; `/` focuses the roster search (UI doctrine).
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
      } else if (
        event.key === "/" &&
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [save]);

  if (scope === undefined || groups === undefined) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-9 w-full max-w-xl" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <EmptyState
        icon={UsersIcon}
        title={
          scope.role === "teacher"
            ? "No assigned classes"
            : "No class groups yet"
        }
        description={
          scope.role === "teacher"
            ? "Attendance opens once an admin assigns you a class, section and batch."
            : "Enroll students into a class, section and batch to start marking attendance."
        }
      />
    );
  }

  const markAllPresent = () => {
    if (roster === undefined) return;
    setOverrides(() => {
      const next = new Map<string, AttendanceStatus>();
      for (const member of roster) next.set(member.subjectId, "present");
      return next;
    });
  };

  const copyYesterday = () => {
    if (roster === undefined || yesterdayRecorded === undefined) return;
    const copied = copyExceptionOverrides(roster, yesterdayRecorded);
    if (copied.size === 0) {
      toast.info(`No exceptions on ${formatCivil(addDaysCivil(date, -1), "medium")}.`);
      return;
    }
    setOverrides(copied);
    toast.info(`Copied ${copied.size} exception(s) from yesterday.`);
  };

  const exceptionCount = counts.absent + counts.late + counts.leave + counts.half_day;

  return (
    <div className="flex flex-col gap-4">
      {/* ---- controls ------------------------------------------------------ */}
      <div className="flex flex-wrap items-center gap-2">
        <ComboBox
          options={groups.map((group) => ({ value: group.key, label: group.label }))}
          value={selectedKey}
          onValueChange={(value) => {
            if (value !== undefined) void setGroupParam(value);
          }}
          placeholder="Pick a class"
          searchPlaceholder="Search classes…"
          className="w-64"
        />
        <DatePicker
          value={date}
          onValueChange={(value) => {
            if (value !== undefined) void setDateParam(value);
          }}
          {...(scope.role === "admin"
            ? {}
            : { fromDate: addDaysCivil(today, -settings.backdateLimitDays) })}
          toDate={today}
          className="w-44"
        />
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Search students…  ( / )"
            className="w-56 ps-8"
            aria-label="Search students"
          />
        </div>
        <div className="ms-auto flex items-center gap-2">
          <Button asChild variant="ghost" size="sm">
            <Link
              href={{ pathname: "/attendance/summary", query: { group: selectedKey } }}
            >
              <CalendarRangeIcon /> Summary
            </Link>
          </Button>
          <Button type="button" onClick={() => void save()} disabled={!canSave}>
            {saving ? "Saving…" : sheetExists ? "Save changes" : "Save attendance"}
          </Button>
        </div>
      </div>

      {/* ---- status line + bulk bar ---------------------------------------- */}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant="secondary">
          {roster === undefined ? "…" : `${roster.length} students`}
        </Badge>
        <span className="text-muted-foreground">
          {exceptionCount === 0
            ? "Everyone present"
            : `${counts.absent} absent · ${counts.late} late · ${counts.leave} leave` +
              (counts.half_day > 0 ? ` · ${counts.half_day} half-day` : "")}
        </span>
        {sheetData?.sheet !== null && sheetData?.sheet !== undefined ? (
          <RecordSyncChip entityId={sheetData.sheet.id} row={sheetData.sheet} />
        ) : sheetData !== undefined ? (
          <Badge variant="outline" className="text-muted-foreground">
            Not marked yet
          </Badge>
        ) : null}
        <div className="ms-auto flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={markAllPresent}>
            <CheckCheckIcon /> All present
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={copyYesterday}>
            <CopyIcon /> Copy yesterday
          </Button>
        </div>
      </div>

      {/* ---- the grid ------------------------------------------------------ */}
      <RegisterGrid
        roster={roster}
        recorded={recorded}
        overrides={overrides}
        remarks={remarks}
        onSetStatus={setStatus}
        onSetRemark={setRemark}
        filter={filter}
        emptyState={
          <EmptyState
            icon={UsersIcon}
            title="No students on this date"
            description={`No enrollments were active in this group on ${formatCivil(date, "long")}.`}
          />
        }
      />
    </div>
  );
}
