"use client";

import { StatusBadge } from "@/components/detail-page";

import { EMPLOYMENT_STATUS_LABEL, type EmploymentStatus } from "../schemas";

/** Employment status → the closest `--status-*` token (06 §3.2). */
const TOKEN: Record<EmploymentStatus, string> = {
  active: "present",
  on_leave: "leave",
  resigned: "resigned", // unknown token → calm neutral badge
  terminated: "absent",
};

export function EmploymentStatusBadge({ status }: { status: EmploymentStatus }) {
  return (
    <StatusBadge
      status={TOKEN[status] ?? status}
      label={EMPLOYMENT_STATUS_LABEL[status] ?? status}
    />
  );
}
