"use client";

import {
  CircleCheckIcon,
  CircleDashedIcon,
  DownloadIcon,
  RotateCcwIcon,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { formatPKR, type Paisa } from "@/lib/money";
import { cn } from "@/lib/utils";
import type { OfflineDb } from "@/offline/db";
import { useLiveRow, useRecordSyncStatus } from "@/offline/read";
import type { ReceiptData } from "@/features/fees/schemas/receipt";
import {
  useReceiptData,
  type AllocationPreviewLine,
} from "@/features/fees/hooks";

import { ReceiptLayout } from "./receipt-layout";
import { PrintReceiptButton } from "./print-receipt";

/**
 * Post-record state of the collect flow (08 §1.6/§1.7): instant success with
 * the provisional number, live-swapped to the official `RCP-…` the moment
 * the push ack lands (`useLiveRow` over the mirror — no polling). A `held`
 * verdict (sync §6 G1) turns the panel amber and explains the review path
 * instead of pretending the cash bounced.
 */

export type PaymentResultState = "pending" | "official" | "held";

/** Pure presentational half — unit-tested without Dexie. */
export function PaymentResultView({
  state,
  displayNo,
  amountPaisa,
  studentName,
  onRecordAnother,
  printButton,
  downloadHref,
  downloadEnabled,
  receiptPreview,
}: {
  state: PaymentResultState;
  displayNo: string;
  amountPaisa: Paisa;
  studentName: string;
  onRecordAnother: () => void;
  printButton?: React.ReactNode;
  downloadHref?: string;
  downloadEnabled?: boolean;
  receiptPreview?: React.ReactNode;
}) {
  const held = state === "held";
  // Keyboard-first: Enter immediately starts the next collection. Imperative
  // focus (not `autoFocus`) — this panel replaces the form the user was in.
  const anotherRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    anotherRef.current?.focus();
  }, []);
  return (
    <div className="space-y-4" data-testid="payment-result">
      <div
        className={cn(
          "rounded-lg border p-4",
          held
            ? "border-status-held/40 bg-status-held/10"
            : "border-status-paid/40 bg-status-paid/10",
        )}
      >
        <div className="flex items-start gap-3">
          {held ? (
            <CircleDashedIcon className="mt-0.5 size-6 shrink-0 text-status-held" aria-hidden />
          ) : (
            <CircleCheckIcon className="mt-0.5 size-6 shrink-0 text-status-paid" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              {held
                ? "Payment held for review"
                : `${formatPKR(amountPaisa)} received from ${studentName}`}
            </p>
            {held ? (
              <p className="mt-1 text-sm text-muted-foreground">
                A very similar payment was collected on another device, so this
                one is parked for an admin — the cash is recorded and nothing is
                lost. No receipt number is issued until it is confirmed.{" "}
                <Link href="/fees/held" className="underline underline-offset-2">
                  Review held payments
                </Link>
              </p>
            ) : (
              <p className="mt-1 text-sm text-muted-foreground">
                {state === "official" ? (
                  <>
                    Receipt <span className="font-mono font-semibold">{displayNo}</span>
                  </>
                ) : (
                  <>
                    Provisional slip{" "}
                    <span className="font-mono font-semibold">{displayNo}</span> —
                    official number issues on sync
                  </>
                )}
              </p>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button ref={anotherRef} onClick={onRecordAnother}>
            <RotateCcwIcon />
            Record another
          </Button>
          {held ? null : printButton}
          {held || downloadHref === undefined ? null : (
            <Button
              asChild={downloadEnabled === true}
              variant="outline"
              disabled={downloadEnabled !== true}
              title={
                downloadEnabled === true
                  ? undefined
                  : "PDF is available once the receipt has synced (needs a connection)"
              }
            >
              {downloadEnabled === true ? (
                <a href={downloadHref} target="_blank" rel="noreferrer">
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
          )}
        </div>
      </div>
      {held ? null : receiptPreview}
    </div>
  );
}

/** Live container: mirror row → result state; receipt data → print/preview. */
export function PaymentResult({
  db,
  online,
  paymentId,
  provisionalNo,
  studentName,
  fallbackAmountPaisa,
  previewAllocations,
  onRecordAnother,
}: {
  db: OfflineDb;
  online: boolean;
  paymentId: string;
  provisionalNo: string;
  studentName: string;
  fallbackAmountPaisa: Paisa;
  previewAllocations: AllocationPreviewLine[];
  onRecordAnother: () => void;
}) {
  const row = useLiveRow(db, "fee_payments", paymentId);
  const syncStatus = useRecordSyncStatus(db, paymentId, row);
  const receipt = useReceiptData(db, paymentId, previewAllocations);

  const receiptNo =
    typeof row?.["receipt_no"] === "string" ? row["receipt_no"] : null;
  const state: PaymentResultState =
    row?.["status"] === "held" || syncStatus === "held"
      ? "held"
      : receiptNo !== null
        ? "official"
        : "pending";
  const data: ReceiptData | undefined = receipt?.data;

  return (
    <PaymentResultView
      state={state}
      displayNo={receiptNo ?? provisionalNo}
      amountPaisa={data?.amountPaisa ?? fallbackAmountPaisa}
      studentName={studentName}
      onRecordAnother={onRecordAnother}
      printButton={<PrintReceiptButton data={data} paymentId={paymentId} />}
      downloadHref={`/api/v1/exports/receipts/${paymentId}`}
      downloadEnabled={online && state === "official"}
      receiptPreview={
        data === undefined ? undefined : (
          <div className="overflow-hidden rounded-lg border bg-white shadow-sm">
            <ReceiptLayout data={data} paymentId={paymentId} />
          </div>
        )
      }
    />
  );
}
