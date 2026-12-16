"use client";

import {
  REPORT_GROUP_LABELS,
  REPORT_GROUPS,
  type ReportMeta,
} from "@/lib/report-catalog";
import type { ReportFormOptions } from "@/features/reports/queries";
import { ReportCardItem } from "@/features/reports/components/report-card-item";

/**
 * The /reports catalog grid (08 §7.1), grouped Students / Attendance /
 * Finance / Academics. The rows arrive pre-filtered by role from the
 * server; the server re-checks per key on every export request.
 *
 * No "recently generated" list on purpose: exports stream on demand and no
 * file is stored server-side (03 §4.2 — export responses are never cached).
 */
export function ReportsCatalog({
  reports,
  options,
  defaultDate,
}: {
  reports: ReportMeta[];
  options: ReportFormOptions;
  defaultDate: string;
}) {
  return (
    <div className="flex flex-col gap-8">
      {REPORT_GROUPS.map((group) => {
        const groupReports = reports.filter((meta) => meta.group === group);
        if (groupReports.length === 0) return null;
        return (
          <section key={group} className="flex flex-col gap-3">
            <h2 className="text-muted-foreground text-sm font-semibold tracking-tight uppercase">
              {REPORT_GROUP_LABELS[group]}
            </h2>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
              {groupReports.map((meta) => (
                <ReportCardItem
                  key={meta.key}
                  meta={meta}
                  options={options}
                  defaultDate={defaultDate}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
