"use client";

import {
  ArrowRightIcon,
  CalendarPlusIcon,
  ClipboardListIcon,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ComboBox } from "@/components/forms";
import { formatCivil, isValidCivilDate } from "@/lib/dates";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import { useSyncContext } from "@/offline/use-sync";

import { sessionStatusVariant } from "@/features/test-sessions/components/sessions-screen";
import {
  TestFormDialog,
  type TestScopeLock,
} from "@/features/test-sessions/components/test-form-dialog";
import {
  useMyTests,
  useOwnTeacher,
  usePortalScope,
  useTeacherGroups,
} from "@/features/portal/hooks";
import type { TeacherGroup } from "@/features/portal/portal-core";

/**
 * `/portal/tests` (07 §7.2 "Tests & marks entry"): every test of the
 * teacher's assigned groups across sessions, with marks progress and
 * enter-marks deep links (the offline grid). The create-test shortcut
 * reuses the test-sessions module's `TestFormDialog` with SCOPE-LOCKED
 * pickers (matrix row 11: teacher C R U own) — test creation itself is an
 * online Server Action, so the button disables offline.
 */

/** Build the dialog's picker lock from the teacher's assigned groups. */
export function scopeLockFromGroups(
  groups: readonly TeacherGroup[],
): TestScopeLock {
  const classIds: string[] = [];
  const sectionIdsByClass = new Map<string, string[]>();
  const subjectIdsByClass = new Map<string, string[]>();
  for (const group of groups) {
    if (!classIds.includes(group.classId)) classIds.push(group.classId);
    const sections = sectionIdsByClass.get(group.classId) ?? [];
    if (!sections.includes(group.sectionId)) sections.push(group.sectionId);
    sectionIdsByClass.set(group.classId, sections);
    const subjects = subjectIdsByClass.get(group.classId) ?? [];
    for (const subjectId of group.subjectIds) {
      if (!subjects.includes(subjectId)) subjects.push(subjectId);
    }
    subjectIdsByClass.set(group.classId, subjects);
  }
  return { classIds, sectionIdsByClass, subjectIdsByClass };
}

export function MyTests() {
  const scope = usePortalScope();
  const db = scope?.db;
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const canCreate = usePermission("test-sessions:create");

  const teacher = useOwnTeacher(scope);
  const groups = useTeacherGroups(db, teacher?.id);
  const sessions = useMyTests(db, groups);

  const [createOpen, setCreateOpen] = React.useState(false);
  const [targetSessionId, setTargetSessionId] = React.useState<string>();

  if (sessions === undefined) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  const openSessions = sessions.filter(
    (session) => session.sessionStatus !== "published",
  );
  const scopeLock =
    groups === undefined ? undefined : scopeLockFromGroups(groups);

  return (
    <div className="flex flex-col gap-4">
      {canCreate ? (
        <div className="flex flex-wrap items-center gap-2">
          <ComboBox
            options={openSessions.map((session) => ({
              value: session.sessionId,
              label: session.sessionName,
            }))}
            value={targetSessionId}
            onValueChange={setTargetSessionId}
            placeholder="Pick a session…"
            className="w-56"
          />
          <Button
            size="sm"
            disabled={!online || targetSessionId === undefined}
            title={online ? undefined : "Requires connection"}
            onClick={() => setCreateOpen(true)}
          >
            <CalendarPlusIcon /> New test
          </Button>
          {!online ? (
            <span className="text-xs text-muted-foreground">
              Creating tests requires a connection — marks entry works offline.
            </span>
          ) : null}
        </div>
      ) : null}

      {sessions.length === 0 ? (
        <EmptyState
          icon={ClipboardListIcon}
          title="No tests yet"
          description="Tests scheduled for your assigned classes appear here."
        />
      ) : (
        sessions.map((session) => (
          <Card key={session.sessionId} className="gap-3 py-4">
            <CardHeader className="flex-row items-center justify-between px-4">
              <CardTitle className="text-sm">{session.sessionName}</CardTitle>
              <Badge variant={sessionStatusVariant(session.sessionStatus)}>
                {session.sessionStatus}
              </Badge>
            </CardHeader>
            <CardContent className="px-4">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Subject</TableHead>
                    <TableHead>Group</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Marks</TableHead>
                    <TableHead>Progress</TableHead>
                    <TableHead className="text-right">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {session.tests.map((test) => {
                    const complete =
                      test.expected > 0 && test.entered >= test.expected;
                    return (
                      <TableRow key={test.testId}>
                        <TableCell className="font-medium">
                          {test.subjectName}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {test.groupLabelText}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {isValidCivilDate(test.testDate)
                            ? formatCivil(test.testDate, "medium")
                            : test.testDate}
                        </TableCell>
                        <TableCell className="tabular-nums">
                          {test.totalMarks}
                        </TableCell>
                        <TableCell>
                          <Badge variant={complete ? "default" : "outline"}>
                            {test.entered}/{test.expected}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button asChild variant="ghost" size="sm">
                            <Link
                              href={{
                                pathname: "/marks",
                                query: {
                                  session: session.sessionId,
                                  test: test.testId,
                                },
                              }}
                            >
                              Enter marks <ArrowRightIcon />
                            </Link>
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        ))
      )}

      {targetSessionId !== undefined ? (
        <TestFormDialog
          db={db ?? null}
          open={createOpen}
          onOpenChange={setCreateOpen}
          sessionId={targetSessionId}
          scopeLock={scopeLock}
          onSaved={() => void sync?.client.syncNow()}
        />
      ) : null}
    </div>
  );
}
