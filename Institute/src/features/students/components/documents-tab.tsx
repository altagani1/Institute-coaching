"use client";

import { FileTextIcon, WifiOffIcon } from "lucide-react";

import { ErrorState } from "@/components/states/error-state";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useStudentDocuments } from "@/features/students/hooks";

/**
 * Documents tab — placeholder list (07 §3.2): the `student_documents` read
 * is wired now; storage upload arrives with the files stage (03 §8).
 * Online-only, like every file surface (sync §10).
 */
export function DocumentsTab({
  studentId,
  online,
}: {
  studentId: string;
  online: boolean;
}) {
  const documents = useStudentDocuments(studentId, online);

  if (!online) {
    return (
      <EmptyState
        icon={WifiOffIcon}
        title="Documents require a connection"
        description="Files are online-only and will load once you are back online."
      />
    );
  }

  if (documents.isPending) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  if (documents.isError) {
    return (
      <ErrorState
        title="Could not load documents"
        description="Check your connection and try again."
        onRetry={() => void documents.refetch()}
      />
    );
  }
  if (documents.data.length === 0) {
    return (
      <EmptyState
        icon={FileTextIcon}
        title="No documents yet"
        description="B-Forms, certificates and transfer letters appear here. Uploading arrives with the files update."
      />
    );
  }

  return (
    <ol className="flex max-w-2xl flex-col gap-2">
      {documents.data.map((doc) => (
        <li
          key={doc.id}
          className="flex items-center justify-between gap-2 rounded-lg border p-3"
        >
          <span className="flex items-center gap-2 text-sm">
            <FileTextIcon className="size-4 text-muted-foreground" />
            {doc.title}
            {doc.originalName !== null ? (
              <span className="text-xs text-muted-foreground">
                {doc.originalName}
              </span>
            ) : null}
          </span>
          <Badge variant="outline">{doc.kind.replace(/_/g, " ")}</Badge>
        </li>
      ))}
    </ol>
  );
}
