"use client";

import { BookOpenIcon, ExternalLinkIcon } from "lucide-react";
import Link from "next/link";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { OfflineDb } from "@/offline/db";

import { useAssignmentGroups } from "../hooks";

/**
 * Assignments — READ view (07 §4.2: `teacher_assignments` is shared with the
 * subjects module, which owns editing; this tab groups the teacher's live
 * assignments per batch/class/section and deep-links there).
 */
export function AssignmentsTab({
  db,
  teacherId,
}: {
  db: OfflineDb;
  teacherId: string;
}) {
  const groups = useAssignmentGroups(db, teacherId);

  if (groups === undefined) {
    return (
      <div className="flex flex-col gap-2">
        {Array.from({ length: 3 }, (_, i) => (
          <Skeleton key={i} className="h-20 w-full" />
        ))}
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <EmptyState
        icon={BookOpenIcon}
        title="No subject assignments"
        description="Assign this teacher to subjects and class groups from the Subjects module."
        action={
          <Button asChild variant="outline">
            <Link href="/subjects">
              Open Subjects <ExternalLinkIcon />
            </Link>
          </Button>
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <Button asChild variant="outline" size="sm">
          <Link href="/subjects">
            Manage in Subjects <ExternalLinkIcon />
          </Link>
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {groups.map((group) => (
          <Card key={group.key}>
            <CardHeader>
              <CardTitle className="text-base">
                {group.className} — {group.sectionName}
              </CardTitle>
              <CardDescription>
                {group.batchName}
                {group.batchStatus === "closed" ? " (closed)" : ""}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-1.5">
              {group.subjects.map((subject) => (
                <Badge key={subject.id} variant="secondary">
                  {subject.name}
                  {subject.code !== "" ? (
                    <span className="text-muted-foreground">
                      &nbsp;{subject.code}
                    </span>
                  ) : null}
                </Badge>
              ))}
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
