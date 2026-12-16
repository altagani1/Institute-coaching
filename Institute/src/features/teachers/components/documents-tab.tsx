"use client";

import { FileTextIcon, UploadIcon } from "lucide-react";

import { EmptyState } from "@/components/states/empty-state";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * Documents (07 §4.3 `teacher_documents` — metadata + `file_id`; uploads are
 * online-only via the shared §8 upload pipeline, which lands in a later
 * stage). Placeholder per the module plan: the table renders here once the
 * files pipeline exists; the upload affordance is visible but disabled so
 * the workflow is discoverable.
 */
export function DocumentsTab() {
  return (
    <EmptyState
      icon={FileTextIcon}
      title="No documents on file"
      description="CNIC copies, contracts, and certificates will be stored here. Uploads arrive with the file-storage pipeline."
      action={
        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Button variant="outline" disabled>
                <UploadIcon /> Upload document
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent>Coming with the file-upload pipeline</TooltipContent>
        </Tooltip>
      }
    />
  );
}
