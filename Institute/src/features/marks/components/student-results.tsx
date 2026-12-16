"use client";

import { DownloadIcon, GraduationCapIcon, WifiOffIcon } from "lucide-react";
import * as React from "react";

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
import { formatCivil, isValidCivilDate, type CivilDate } from "@/lib/dates";
import { useOnlineStatus } from "@/hooks/use-online-status";

import { listStudentReportCardsAction } from "../actions";
import type { StudentReportCardSummary } from "../schemas";

/**
 * Result history (08 §6.5) — the student profile Results tab, composed at
 * the app layer like the attendance/fees tabs. `report_cards` is Category O
 * (never mirrored), so this is an ONLINE-ONLY read via the module's Server
 * Action; offline it degrades to an explicit "connect to view" state.
 */
export function StudentResults({ studentId }: { studentId: string }) {
  const online = useOnlineStatus();
  // Keyed result: a key mismatch IS the loading state (no synchronous
  // setState inside the effect — react-hooks/set-state-in-effect).
  const [loaded, setLoaded] = React.useState<{
    key: string;
    cards: StudentReportCardSummary[] | "error";
  } | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    if (!online) return undefined;
    void listStudentReportCardsAction({ studentId }).then((result) => {
      if (cancelled) return;
      setLoaded({ key: studentId, cards: result.ok ? result.data : "error" });
    });
    return () => {
      cancelled = true;
    };
  }, [studentId, online]);

  const cards: StudentReportCardSummary[] | "loading" | "error" =
    loaded === null || loaded.key !== studentId ? "loading" : loaded.cards;

  if (!online) {
    return (
      <EmptyState
        icon={WifiOffIcon}
        title="Results need a connection"
        description="Published report cards are stored on the server — reconnect to view or download them."
      />
    );
  }
  if (cards === "loading") {
    return <Skeleton className="h-40 w-full" aria-busy="true" />;
  }
  if (cards === "error") {
    return (
      <EmptyState
        icon={GraduationCapIcon}
        title="Could not load results"
        description="Try again in a moment."
      />
    );
  }
  if (cards.length === 0) {
    return (
      <EmptyState
        icon={GraduationCapIcon}
        title="No published results yet"
        description="Report cards appear here once an admin publishes a test session."
      />
    );
  }

  return (
    <div className="rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Session</TableHead>
            <TableHead>Marks</TableHead>
            <TableHead>%</TableHead>
            <TableHead>Grade</TableHead>
            <TableHead>Position</TableHead>
            <TableHead>Published</TableHead>
            <TableHead className="w-32 text-right">
              <span className="sr-only">Download</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {cards.map((card) => (
            <TableRow key={card.reportCardId}>
              <TableCell className="font-medium">
                {card.sessionName}
                {card.underCorrection ? (
                  <Badge variant="outline" className="ms-2 text-status-held">
                    Under correction
                  </Badge>
                ) : null}
              </TableCell>
              <TableCell className="tabular-nums">
                {card.totalObtained}/{card.totalMaximum}
              </TableCell>
              <TableCell className="tabular-nums">
                {(card.percentBp / 100).toFixed(2)}%
              </TableCell>
              <TableCell>
                <Badge variant="secondary">{card.grade}</Badge>
              </TableCell>
              <TableCell>
                {card.rankInSection === null
                  ? "—"
                  : card.sectionCohort === null
                    ? String(card.rankInSection)
                    : `${card.rankInSection} of ${card.sectionCohort}`}
              </TableCell>
              <TableCell className="text-muted-foreground">
                {isValidCivilDate(card.publishedAt.slice(0, 10))
                  ? formatCivil(card.publishedAt.slice(0, 10) as CivilDate, "medium")
                  : card.publishedAt.slice(0, 10)}
              </TableCell>
              <TableCell className="text-right">
                <Button asChild variant="ghost" size="sm">
                  <a
                    href={`/api/v1/exports/report-cards/${card.reportCardId}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <DownloadIcon /> PDF
                  </a>
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
