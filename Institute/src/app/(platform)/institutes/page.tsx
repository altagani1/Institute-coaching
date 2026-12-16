import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";
import { Building2Icon, PlusIcon } from "lucide-react";

import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { listInstitutes } from "@/features/platform/queries";

export const metadata: Metadata = {
  title: "Institutes",
};

const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

const STATUS_VARIANT = {
  active: "secondary",
  suspended: "destructive",
  archived: "outline",
} as const;

async function InstitutesTable() {
  const institutes = await listInstitutes();

  if (institutes.length === 0) {
    return (
      <EmptyState
        icon={Building2Icon}
        title="No institutes yet"
        description="Provision the first institute to get started."
        action={
          <Button asChild>
            <Link href="/institutes/new">
              <PlusIcon /> New institute
            </Link>
          </Button>
        }
      />
    );
  }

  return (
    <Card>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Slug</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Students</TableHead>
              <TableHead>Created</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {institutes.map((institute) => (
              <TableRow key={institute.id}>
                <TableCell className="font-medium">
                  <Link
                    href={`/institutes/${institute.id}` as never}
                    className="hover:underline"
                  >
                    {institute.name}
                  </Link>
                </TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">
                  {institute.slug}
                </TableCell>
                <TableCell>
                  <Badge variant={STATUS_VARIANT[institute.status]}>
                    {institute.status}
                  </Badge>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {institute.studentCount}
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {dateFormat.format(institute.createdAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

/** Platform console home: every institute with headline facts (06 §4 tier-1 table). */
export default function InstitutesPage() {
  return (
    <>
      <PageHeader
        title="Institutes"
        description="Every institute on the platform."
        actions={
          <Button asChild>
            <Link href="/institutes/new">
              <PlusIcon /> New institute
            </Link>
          </Button>
        }
      />
      <Suspense fallback={<PageSkeleton table statCards={0} chartCards={0} />}>
        <InstitutesTable />
      </Suspense>
    </>
  );
}
