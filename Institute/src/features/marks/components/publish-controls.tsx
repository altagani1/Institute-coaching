"use client";

import { MegaphoneIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { Button } from "@/components/ui/button";
import { usePermission } from "@/hooks/use-permission";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { useSyncContext } from "@/offline/use-sync";
import { useLiveData } from "@/offline/read";

import { publishResultsAction } from "../actions";

/**
 * Publish/republish controls (08 §6.4) — app-layer composed into the
 * session detail's `publishSlot` (features never import features). Admin
 * `marks:approve` only; ONLINE-ONLY (publication is a category-O act);
 * `MRK_INCOMPLETE_ENTRY` comes back with the gap list.
 */
export function PublishControls({ sessionId }: { sessionId: string }) {
  const canPublish = usePermission("marks:approve");
  const online = useOnlineStatus();
  const sync = useSyncContext();
  const confirm = useConfirm();
  const [publishing, setPublishing] = React.useState(false);

  const status = useLiveData(async () => {
    if (sync === null) return undefined;
    const session = await sync.db.test_sessions.get(sessionId);
    if (session === undefined) return undefined;
    const value = session["status"];
    return typeof value === "string" ? value : "draft";
  }, [sync?.db.name, sessionId]);

  if (!canPublish || status === undefined) return null;
  const republish = status === "published";

  const publish = async () => {
    const confirmed = await confirm({
      title: republish ? "Republish results?" : "Publish results?",
      description: republish
        ? "The whole cohort recomputes (a correction moves other students' ranks); the prior snapshots are preserved in the audit log."
        : "Grades and ranks are computed and frozen into report cards; teachers are notified.",
      confirmLabel: republish ? "Republish" : "Publish",
    });
    if (!confirmed) return;
    setPublishing(true);
    try {
      const result = await publishResultsAction({ testSessionId: sessionId });
      if (result.ok) {
        toast.success(
          `${republish ? "Republished" : "Published"} results for ${result.data.studentCount} student(s).`,
        );
        void sync?.client.syncNow();
      } else {
        const error = result.error.error;
        if (error.code === "MRK_INCOMPLETE_ENTRY") {
          const details = error.details as
            | { gaps?: { studentName: string; subjectName: string }[]; total?: number }
            | undefined;
          const preview = (details?.gaps ?? [])
            .slice(0, 3)
            .map((gap) => `${gap.studentName} (${gap.subjectName})`)
            .join(", ");
          toast.error(error.message, {
            description: preview === "" ? undefined : `Missing: ${preview}…`,
          });
        } else {
          toast.error(error.message);
        }
      }
    } finally {
      setPublishing(false);
    }
  };

  return (
    <Button
      type="button"
      size="sm"
      variant={republish ? "outline" : "default"}
      disabled={!online || publishing}
      title={online ? undefined : "Publishing requires a connection."}
      onClick={() => void publish()}
    >
      <MegaphoneIcon />
      {publishing ? "Publishing…" : republish ? "Republish results" : "Publish results"}
    </Button>
  );
}
