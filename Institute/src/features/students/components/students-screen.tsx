"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { UserPlusIcon, UsersIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryState } from "nuqs";
import * as React from "react";

import {
  DataTable,
  DataTableColumnHeader,
  syncChipColumn,
} from "@/components/data-table";
import { StatusBadge } from "@/components/detail-page";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  useBatches,
  useClasses,
  useOfflineDb,
  useSections,
} from "@/features/students/structure-hooks";
import { useCan, useStudentsIndex } from "@/features/students/hooks";
import type { StudentListRow } from "@/features/students/types";

/**
 * /students — the highest-traffic screen (07 §3.2): a virtualized DataTable
 * over the Dexie mirror. Search matches name / admission no / father name /
 * phone last-4 instantly and locally; batch/class/section/status facets live
 * in the URL (nuqs). Row → profile; `/` focuses search; Enter opens the
 * first result. Class-B: no server on the read path.
 */

const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
  { value: "alumni", label: "Alumni" },
] as const;

function FacetSelect({
  value,
  onChange,
  placeholder,
  options,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  placeholder: string;
  options: readonly { value: string; label: string }[];
}) {
  return (
    <Select
      value={value ?? ""}
      onValueChange={(next) => onChange(next === "" ? null : next)}
    >
      {/* role=combobox does not name itself from content — label explicitly */}
      <SelectTrigger size="sm" className="w-[140px]" aria-label={placeholder}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function StudentsScreen() {
  const router = useRouter();
  const db = useOfflineDb();
  const canAdmit = useCan("students:create");

  const [batchId, setBatchId] = useQueryState("batch");
  const [classId, setClassId] = useQueryState("class");
  const [sectionId, setSectionId] = useQueryState("section");
  const [status, setStatus] = useQueryState("status");

  const batches = useBatches(db);
  const classes = useClasses(db);
  const sections = useSections(db);

  const labels = React.useMemo(
    () => ({
      classNameById: new Map((classes ?? []).map((row) => [row.id, row.name])),
      sectionNameById: new Map((sections ?? []).map((row) => [row.id, row.name])),
      batchNameById: new Map((batches ?? []).map((row) => [row.id, row.name])),
    }),
    [classes, sections, batches],
  );

  const rows = useStudentsIndex(
    {
      ...(batchId === null ? {} : { batchId }),
      ...(classId === null ? {} : { classId }),
      ...(sectionId === null ? {} : { sectionId }),
      ...(status === null ? {} : { status }),
    },
    labels,
  );

  const columns = React.useMemo<ColumnDef<StudentListRow, never>[]>(
    () => [
      syncChipColumn<StudentListRow>(),
      {
        accessorKey: "admission",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Admission #" />
        ),
        cell: ({ row }) => (
          <span
            className={
              row.original.provisional
                ? "font-mono text-xs text-muted-foreground"
                : "font-mono text-xs"
            }
          >
            {row.original.admission === "" ? "—" : row.original.admission}
          </span>
        ),
      },
      {
        accessorKey: "name",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Name" />
        ),
        cell: ({ row }) => (
          <div className="flex flex-col">
            <span className="font-medium">{row.original.name}</span>
            {row.original.fatherName !== "" ? (
              <span className="text-xs text-muted-foreground">
                s/o {row.original.fatherName}
              </span>
            ) : null}
          </div>
        ),
      },
      {
        accessorKey: "groupLabel",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Class" />
        ),
      },
      {
        accessorKey: "rollNo",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Roll #" />
        ),
        cell: ({ row }) => (
          <span className="font-mono text-xs">
            {row.original.rollNo === "" ? "—" : row.original.rollNo}
          </span>
        ),
      },
      {
        accessorKey: "phoneLast4",
        header: "Phone",
        enableSorting: false,
        cell: ({ row }) =>
          row.original.phoneLast4 === "" ? (
            "—"
          ) : (
            <span className="font-mono text-xs">•••{row.original.phoneLast4}</span>
          ),
      },
      {
        accessorKey: "status",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Status" />
        ),
        cell: ({ row }) =>
          row.original.status === "active" ? (
            <StatusBadge status="present" label="Active" />
          ) : (
            <StatusBadge status={row.original.status} label={row.original.status === "inactive" ? "Inactive" : "Alumni"} />
          ),
      },
    ],
    [],
  );

  if (db === null) {
    return <PageSkeleton />;
  }

  const hasFilters =
    batchId !== null || classId !== null || sectionId !== null || status !== null;

  return (
    <>
      <DataTable<StudentListRow>
        columns={columns}
        data={rows}
        searchableKeys={["name", "admission", "fatherName", "phoneLast4"]}
        searchPlaceholder="Search name, admission #, phone…  ( / )"
        onRowClick={(row) => router.push(`/students/${row.id}`)}
        initialSorting={[{ id: "name", desc: false }]}
        toolbar={
          <div className="flex flex-wrap items-center gap-2">
            <FacetSelect
              value={batchId}
              onChange={(v) => void setBatchId(v)}
              placeholder="Batch"
              options={(batches ?? []).map((b) => ({ value: b.id, label: b.name }))}
            />
            <FacetSelect
              value={classId}
              onChange={(v) => {
                void setClassId(v);
                void setSectionId(null);
              }}
              placeholder="Class"
              options={(classes ?? []).map((c) => ({ value: c.id, label: c.name }))}
            />
            <FacetSelect
              value={sectionId}
              onChange={(v) => void setSectionId(v)}
              placeholder="Section"
              options={(sections ?? [])
                .filter((s) => classId === null || s.class_id === classId)
                .map((s) => ({ value: s.id, label: s.name }))}
            />
            <FacetSelect
              value={status}
              onChange={(v) => void setStatus(v)}
              placeholder="Status"
              options={STATUS_OPTIONS}
            />
            {hasFilters ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  void setBatchId(null);
                  void setClassId(null);
                  void setSectionId(null);
                  void setStatus(null);
                }}
              >
                <XIcon />
                Clear
              </Button>
            ) : null}
          </div>
        }
        emptyState={
          <EmptyState
            icon={UsersIcon}
            title="No students yet"
            description="Admit your first student — it works offline and syncs automatically."
            action={
              canAdmit ? (
                <Button asChild>
                  <Link href="/students/new">
                    <UserPlusIcon />
                    New admission
                  </Link>
                </Button>
              ) : undefined
            }
          />
        }
      />
    </>
  );
}
