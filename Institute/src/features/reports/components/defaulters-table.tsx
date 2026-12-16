"use client";

import type { ColumnDef } from "@tanstack/react-table";

import { DataTable } from "@/components/data-table";
import { formatPKR } from "@/lib/money";
import type { DefaulterViewRow } from "@/features/reports/queries";

/**
 * The /reports/defaulters DataTable (08 §1.9 aging buckets). Amounts arrive
 * as safe-integer paisa numbers across the DTO edge (ADR-7) and format
 * through `formatPKR` at render.
 */

function money(value: number): string {
  return formatPKR(BigInt(Math.trunc(value)));
}

const columns: ColumnDef<DefaulterViewRow, never>[] = [
  {
    accessorKey: "admissionNo",
    header: "Adm. No",
  },
  {
    accessorKey: "studentName",
    header: "Student",
  },
  {
    accessorKey: "group",
    header: "Class",
  },
  {
    accessorKey: "invoiceCount",
    header: "Invoices",
  },
  {
    accessorKey: "bucket30",
    header: "1–30 days",
    cell: ({ row }) => (
      <span className="tabular-nums">{money(row.original.bucket30)}</span>
    ),
  },
  {
    accessorKey: "bucket60",
    header: "31–60 days",
    cell: ({ row }) => (
      <span className="tabular-nums">{money(row.original.bucket60)}</span>
    ),
  },
  {
    accessorKey: "bucket90",
    header: "61–90 days",
    cell: ({ row }) => (
      <span className="tabular-nums">{money(row.original.bucket90)}</span>
    ),
  },
  {
    accessorKey: "bucket90Plus",
    header: "90+ days",
    cell: ({ row }) => (
      <span className="tabular-nums">{money(row.original.bucket90Plus)}</span>
    ),
  },
  {
    accessorKey: "totalDue",
    header: "Total due",
    cell: ({ row }) => (
      <span className="font-medium tabular-nums">
        {money(row.original.totalDue)}
      </span>
    ),
  },
  {
    accessorKey: "lastFollowUp",
    header: "Last follow-up",
    cell: ({ row }) => (
      <span className="text-muted-foreground">
        {row.original.lastFollowUp ?? "—"}
      </span>
    ),
  },
];

export function DefaultersTable({ rows }: { rows: DefaulterViewRow[] }) {
  return (
    <DataTable
      columns={columns}
      data={rows}
      searchableKeys={["studentName", "admissionNo", "group"]}
      searchPlaceholder="Search defaulters…"
      getRowId={(row) => row.studentId}
      initialSorting={[{ id: "totalDue", desc: true }]}
    />
  );
}
