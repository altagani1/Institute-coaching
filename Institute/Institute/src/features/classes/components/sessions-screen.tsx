"use client";

import {
  ArrowLeftIcon,
  CalendarRangeIcon,
  CheckCircle2Icon,
  LockIcon,
  PencilIcon,
  PlusIcon,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { PageHeader } from "@/components/layout/page-header";
import { RecordSyncChip } from "@/components/data-table";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import { asCivilDate, formatCivil, isValidCivilDate } from "@/lib/dates";
import type { ActionResult } from "@/lib/result";
import { useSyncContext } from "@/offline/use-sync";

import { closeBatchAction, setCurrentSessionAction } from "../actions";
import { useBatches, useOfflineDb, useSessions } from "../hooks/use-structure";
import type { BatchRow, SessionRow } from "../types";
import { BatchFormDialog } from "./batch-form-dialog";
import { SessionBatchWizard } from "./session-batch-wizard";
import { SessionEditDialog } from "./session-edit-dialog";

/**
 * /classes/sessions — sessions & batches management (07 §1.2): create the
 * next session + batch while the current one still runs (overlap is normal;
 * only `is_current` is single-valued), make a session current, close a batch
 * with a confirm that explains the consequences.
 */
export function SessionsScreen() {
  const db = useOfflineDb();
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const confirm = useConfirm();

  const canCreate = usePermission("classes:create");
  const canUpdate = usePermission("classes:update");

  const sessions = useSessions(db);
  const batches = useBatches(db);

  const [wizardOpen, setWizardOpen] = React.useState(false);
  const [editSession, setEditSession] = React.useState<SessionRow>();
  const [batchDialog, setBatchDialog] = React.useState<{
    open: boolean;
    sessionId: string;
    sessionName: string;
    editing?: BatchRow;
  }>({ open: false, sessionId: "", sessionName: "" });

  const runAction = React.useCallback(
    async (label: string, action: () => Promise<ActionResult<unknown>>) => {
      const result = await action();
      if (result.ok) {
        toast.success(label);
        void sync?.client.syncNow();
      } else {
        toast.error(result.error.error.message, {
          description: result.error.error.code,
        });
      }
    },
    [sync],
  );

  const onMakeCurrent = React.useCallback(
    async (session: SessionRow) => {
      const confirmed = await confirm({
        title: `Make ${session.name} the current session?`,
        description:
          "Dashboards, invoicing and reports treat the current session as " +
          "“now”. The previous current session stays open — it just stops " +
          "being the default.",
        confirmLabel: "Make current",
      });
      if (!confirmed) return;
      await runAction(`${session.name} is now current`, () =>
        setCurrentSessionAction({ sessionId: session.id }),
      );
    },
    [confirm, runAction],
  );

  const onCloseBatch = React.useCallback(
    async (batch: BatchRow) => {
      const confirmed = await confirm({
        title: `Close batch ${batch.name}?`,
        description:
          "Closing is only possible once no students are actively enrolled " +
          "in it. It freezes the batch's timetable and structure and marks " +
          "the cohort finished. Attendance, marks and fee history remain " +
          "readable. This cannot be undone from this screen.",
        confirmLabel: "Close batch",
        destructive: true,
      });
      if (!confirmed) return;
      await runAction(`Batch ${batch.name} closed`, () =>
        closeBatchAction({ batchId: batch.id }),
      );
    },
    [confirm, runAction],
  );

  const liveSessions = sessions?.filter((row) => row.deleted_at == null);
  const liveBatches = (batches ?? []).filter((row) => row.deleted_at == null);

  const formatRange = (session: SessionRow): string => {
    const start = isValidCivilDate(session.start_date)
      ? formatCivil(asCivilDate(session.start_date), "medium")
      : session.start_date;
    const end = isValidCivilDate(session.end_date)
      ? formatCivil(asCivilDate(session.end_date), "medium")
      : session.end_date;
    return `${start} — ${end}`;
  };

  return (
    <>
      <PageHeader
        title="Sessions & batches"
        description="Academic calendars and the cohorts that enroll into them."
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/classes">
                <ArrowLeftIcon aria-hidden="true" /> Classes
              </Link>
            </Button>
            {canCreate ? (
              <Button onClick={() => setWizardOpen(true)}>
                <PlusIcon aria-hidden="true" /> New session & batch
              </Button>
            ) : null}
          </>
        }
      />

      {liveSessions === undefined ? (
        <PageSkeleton />
      ) : liveSessions.length === 0 ? (
        <EmptyState
          icon={CalendarRangeIcon}
          title="No academic sessions yet"
          description="Create your first session (e.g. 2026-27) — its batch is created with it."
          action={
            canCreate ? (
              <Button onClick={() => setWizardOpen(true)}>
                <PlusIcon aria-hidden="true" /> New session & batch
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {liveSessions.map((session) => {
            const sessionBatches = liveBatches.filter(
              (batch) => batch.academic_session_id === session.id,
            );
            return (
              <Card key={session.id} data-pending={session._pending === true}>
                <CardHeader className="flex flex-row items-start justify-between gap-2">
                  <div>
                    <CardTitle className="flex items-center gap-2">
                      {session.name}
                      {session.is_current ? (
                        <Badge className="gap-1">
                          <CheckCircle2Icon
                            className="size-3"
                            aria-hidden="true"
                          />
                          Current
                        </Badge>
                      ) : null}
                      <RecordSyncChip entityId={session.id} row={session} />
                    </CardTitle>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {formatRange(session)}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {canUpdate ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Edit ${session.name}`}
                        onClick={() => setEditSession(session)}
                      >
                        <PencilIcon aria-hidden="true" />
                      </Button>
                    ) : null}
                    {canUpdate && !session.is_current ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!online}
                        title={online ? undefined : "Requires connection"}
                        onClick={() => void onMakeCurrent(session)}
                      >
                        Make current
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-2">
                  <p className="text-xs font-medium text-muted-foreground uppercase">
                    Batches
                  </p>
                  {sessionBatches.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No batches yet.
                    </p>
                  ) : (
                    sessionBatches.map((batch) => (
                      <div
                        key={batch.id}
                        className="flex items-center justify-between gap-2 rounded-md border px-3 py-2"
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium">
                            {batch.name}
                          </span>
                          {batch.status === "closed" ? (
                            <Badge variant="secondary" className="gap-1">
                              <LockIcon className="size-3" aria-hidden="true" />
                              Closed
                            </Badge>
                          ) : (
                            <Badge variant="outline">Active</Badge>
                          )}
                          <RecordSyncChip entityId={batch.id} row={batch} />
                        </div>
                        {canUpdate && batch.status === "active" ? (
                          <div className="flex gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                setBatchDialog({
                                  open: true,
                                  sessionId: session.id,
                                  sessionName: session.name,
                                  editing: batch,
                                })
                              }
                            >
                              Rename
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive"
                              disabled={!online}
                              title={
                                online ? undefined : "Requires connection"
                              }
                              onClick={() => void onCloseBatch(batch)}
                            >
                              Close
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ))
                  )}
                  {canCreate ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="self-start text-muted-foreground"
                      onClick={() =>
                        setBatchDialog({
                          open: true,
                          sessionId: session.id,
                          sessionName: session.name,
                        })
                      }
                    >
                      <PlusIcon aria-hidden="true" /> Add batch
                    </Button>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <SessionBatchWizard
        db={db}
        open={wizardOpen}
        onOpenChange={setWizardOpen}
        sessions={sessions ?? []}
        batches={batches ?? []}
      />
      <SessionEditDialog
        db={db}
        open={editSession !== undefined}
        onOpenChange={(open) => {
          if (!open) setEditSession(undefined);
        }}
        session={editSession}
        sessions={sessions ?? []}
      />
      <BatchFormDialog
        db={db}
        open={batchDialog.open}
        onOpenChange={(open) =>
          setBatchDialog((state) => ({ ...state, open }))
        }
        sessionId={batchDialog.sessionId}
        sessionName={batchDialog.sessionName}
        {...(batchDialog.editing !== undefined
          ? { editing: batchDialog.editing }
          : {})}
        allBatches={batches ?? []}
      />
    </>
  );
}
