"use client";

import {
  ArrowRightIcon,
  CalendarPlusIcon,
  LayersIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatCivil, isValidCivilDate } from "@/lib/dates";
import { usePermission } from "@/hooks/use-permission";
import { useSyncContext } from "@/offline/use-sync";

import { deleteTestAction, updateTestSessionAction } from "../actions";
import {
  useSessionInfo,
  useSessionTests,
  useTestSessionsScope,
  type SessionTestRow,
} from "../hooks";
import { sessionStatusVariant } from "./sessions-screen";
import { BulkAddTestsDialog } from "./bulk-add-dialog";
import { TestFormDialog } from "./test-form-dialog";

/**
 * `/test-sessions/[id]` (08 §5.2): the session matrix — tests grouped by
 * class, per-test marks-entry progress, status controls and the publish
 * seam. Reads the mirror; writes are online Server Actions + `syncNow()`.
 *
 * `publishSlot` is app-layer composed (ADR-1: features never import
 * features) — the route injects the marks module's publish controls.
 */

const NEXT_STATUS: Record<string, { to: "scheduled" | "ongoing" | "completed"; label: string } | undefined> = {
  draft: { to: "scheduled", label: "Mark scheduled" },
  scheduled: { to: "ongoing", label: "Mark ongoing" },
  ongoing: { to: "completed", label: "Mark completed" },
};

export function SessionDetail({
  sessionId,
  publishSlot,
}: {
  sessionId: string;
  publishSlot?: React.ReactNode;
}) {
  const scope = useTestSessionsScope();
  const sync = useSyncContext();
  const confirm = useConfirm();
  const session = useSessionInfo(scope?.db, sessionId);
  const groups = useSessionTests(scope?.db, sessionId);
  const canUpdate = usePermission("test-sessions:update");
  const canCreate = usePermission("test-sessions:create");
  const canDelete = usePermission("test-sessions:delete");

  const [testDialogOpen, setTestDialogOpen] = React.useState(false);
  const [bulkOpen, setBulkOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<SessionTestRow | undefined>();

  if (scope === undefined || session === undefined || groups === undefined) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-9 w-full max-w-xl" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (session === null) {
    return (
      <EmptyState
        icon={LayersIcon}
        title="Session not found"
        description="It may not have synced to this device yet — try again after a sync."
      />
    );
  }

  const published = session.status === "published";
  const advance = NEXT_STATUS[session.status];

  const advanceStatus = async () => {
    if (advance === undefined) return;
    const result = await updateTestSessionAction({ sessionId, status: advance.to });
    if (result.ok) {
      toast.success(`Session is now ${advance.to}.`);
      void sync?.client.syncNow();
    } else {
      toast.error(result.error.error.message);
    }
  };

  const removeTest = async (test: SessionTestRow) => {
    const confirmed = await confirm({
      title: `Delete the ${test.subjectName} test?`,
      description:
        "Only tests without mark entries can be deleted. This cannot be undone.",
      confirmLabel: "Delete test",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteTestAction({ testId: test.id });
    if (result.ok) {
      toast.success("Test deleted");
      void sync?.client.syncNow();
    } else {
      toast.error(result.error.error.message);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* ---- header ---------------------------------------------------------- */}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={sessionStatusVariant(session.status)}>{session.status}</Badge>
        <span className="text-muted-foreground">
          {isValidCivilDate(session.startDate)
            ? formatCivil(session.startDate, "medium")
            : session.startDate}
          {" – "}
          {isValidCivilDate(session.endDate)
            ? formatCivil(session.endDate, "medium")
            : session.endDate}
          {" · "}
          {session.academicSessionName}
          {" · scheme: "}
          {session.gradingSchemeName}
        </span>
        <div className="ms-auto flex items-center gap-2">
          {canUpdate && !published && advance !== undefined ? (
            <Button type="button" variant="outline" size="sm" onClick={() => void advanceStatus()}>
              {advance.label}
            </Button>
          ) : null}
          {canCreate && !published ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setBulkOpen(true)}
              >
                <LayersIcon /> Add all subjects
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setEditing(undefined);
                  setTestDialogOpen(true);
                }}
              >
                <CalendarPlusIcon /> Add test
              </Button>
            </>
          ) : null}
          {publishSlot}
        </div>
      </div>

      {/* ---- tests grouped by class ------------------------------------------ */}
      {groups.length === 0 ? (
        <EmptyState
          icon={CalendarPlusIcon}
          title="No tests scheduled"
          description="Add tests per class-section — or “Add all subjects” for a whole class at once."
        />
      ) : (
        groups.map((group) => (
          <div key={group.classId} className="rounded-md border">
            <div className="border-b bg-muted/40 px-3 py-2 text-sm font-semibold">
              {group.className}
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Subject</TableHead>
                  <TableHead>Section</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead>Marks</TableHead>
                  <TableHead>Teacher</TableHead>
                  <TableHead>Progress</TableHead>
                  <TableHead className="w-40 text-right">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {group.tests.map((test) => {
                  const complete = test.expected > 0 && test.entered >= test.expected;
                  return (
                    <TableRow key={test.id}>
                      <TableCell className="font-medium">{test.subjectName}</TableCell>
                      <TableCell>{test.sectionName}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {isValidCivilDate(test.testDate)
                          ? formatCivil(test.testDate, "medium")
                          : test.testDate}
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {test.totalMarks}
                        {test.passingMarks === null ? "" : ` / pass ${test.passingMarks}`}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {test.teacherName ?? "—"}
                      </TableCell>
                      <TableCell>
                        <Badge variant={complete ? "default" : "outline"}>
                          {test.entered}/{test.expected}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button asChild variant="ghost" size="sm">
                            <Link
                              href={{
                                pathname: "/marks",
                                query: { session: sessionId, test: test.id },
                              }}
                            >
                              Enter marks <ArrowRightIcon />
                            </Link>
                          </Button>
                          {canUpdate && !published ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={`Edit ${test.subjectName} test`}
                              onClick={() => {
                                setEditing(test);
                                setTestDialogOpen(true);
                              }}
                            >
                              <PencilIcon />
                            </Button>
                          ) : null}
                          {canDelete && !published ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={`Delete ${test.subjectName} test`}
                              onClick={() => void removeTest(test)}
                            >
                              <Trash2Icon />
                            </Button>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ))
      )}

      <TestFormDialog
        db={scope.db}
        open={testDialogOpen}
        onOpenChange={setTestDialogOpen}
        sessionId={sessionId}
        editing={editing}
        onSaved={() => void sync?.client.syncNow()}
      />
      <BulkAddTestsDialog
        db={scope.db}
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        sessionId={sessionId}
        onSaved={() => void sync?.client.syncNow()}
      />
    </div>
  );
}
