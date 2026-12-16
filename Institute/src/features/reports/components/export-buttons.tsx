"use client";

import { DownloadIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { ExportFormat } from "@/lib/report-catalog";
import { useOnlineStatus } from "@/hooks/use-online-status";

/**
 * Format download buttons for one report (06 offline doctrine: exports are
 * online-only — offline they render disabled with a tooltip, never hidden).
 * Each click streams `GET /api/v1/exports/{key}?…&format=` in a new tab;
 * nothing is stored server-side (files stream on demand).
 */

const FORMAT_LABELS: Record<ExportFormat, string> = {
  pdf: "PDF",
  xlsx: "Excel",
  csv: "CSV",
};

export function buildExportUrl(
  reportKey: string,
  params: Record<string, string>,
  format: ExportFormat,
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== "") query.set(name, value);
  }
  query.set("format", format);
  return `/api/v1/exports/${reportKey}?${query.toString()}`;
}

export function ExportButtons({
  reportKey,
  formats,
  params,
  missingRequired = false,
  size = "sm",
}: {
  reportKey: string;
  formats: readonly ExportFormat[];
  params: Record<string, string>;
  /** Required fields not filled yet — buttons disabled with a hint. */
  missingRequired?: boolean;
  size?: "sm" | "default";
}) {
  const online = useOnlineStatus();
  const disabled = !online || missingRequired;
  const reason = !online
    ? "You're offline — exports need a connection."
    : "Fill the required fields first.";

  return (
    <div className="flex flex-wrap items-center gap-2">
      {formats.map((format) => {
        const button = (
          <Button
            key={format}
            type="button"
            variant="outline"
            size={size}
            disabled={disabled}
            aria-disabled={disabled}
            onClick={() => {
              if (!disabled) {
                window.open(
                  buildExportUrl(reportKey, params, format),
                  "_blank",
                  "noopener",
                );
              }
            }}
          >
            <DownloadIcon aria-hidden="true" />
            {FORMAT_LABELS[format]}
          </Button>
        );
        if (!disabled) return button;
        return (
          <Tooltip key={format}>
            {/* span wrapper: disabled buttons don't fire pointer events */}
            <TooltipTrigger asChild>
              <span>{button}</span>
            </TooltipTrigger>
            <TooltipContent>{reason}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
