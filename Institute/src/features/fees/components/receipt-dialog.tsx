"use client";

import { DownloadIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useOnlineStatus } from "@/hooks/use-online-status";
import type { OfflineDb } from "@/offline/db";

import { useReceiptData } from "@/features/fees/hooks";
import { receiptDisplayNo } from "@/features/fees/schemas/receipt";

import { PrintReceiptButton } from "./print-receipt";
import { ReceiptLayout } from "./receipt-layout";

/**
 * Receipt reprint surface (08 §1.7): live mirror data, so a post-sync
 * reprint shows the official `RCP-…` with the provisional as alias, and a
 * voided payment renders the VOIDED watermark + reason. PDF archival copy
 * via the export route (online, official receipts only).
 */
export function ReceiptDialog({
  db,
  paymentId,
  onClose,
}: {
  db: OfflineDb;
  paymentId: string | null;
  onClose: () => void;
}) {
  const online = useOnlineStatus();
  const receipt = useReceiptData(db, paymentId ?? undefined);

  return (
    <Dialog
      open={paymentId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            Receipt{receipt === undefined ? "" : ` ${receiptDisplayNo(receipt.data)}`}
          </DialogTitle>
          <DialogDescription>
            {receipt?.synced === true
              ? "Official receipt."
              : "Provisional — the official number issues on sync."}
          </DialogDescription>
        </DialogHeader>
        {receipt === undefined || paymentId === null ? null : (
          <div className="overflow-hidden rounded-md border bg-white">
            <ReceiptLayout data={receipt.data} paymentId={paymentId} />
          </div>
        )}
        <DialogFooter>
          <PrintReceiptButton
            data={receipt?.data}
            paymentId={paymentId ?? undefined}
          />
          <Button
            asChild={online && receipt?.synced === true}
            disabled={!(online && receipt?.synced === true)}
            title={
              online && receipt?.synced === true
                ? undefined
                : "PDF needs a connection and a synced receipt"
            }
          >
            {online && receipt?.synced === true && paymentId !== null ? (
              <a
                href={`/api/v1/exports/receipts/${paymentId}`}
                target="_blank"
                rel="noreferrer"
              >
                <DownloadIcon />
                Download PDF
              </a>
            ) : (
              <span>
                <DownloadIcon />
                Download PDF
              </span>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
