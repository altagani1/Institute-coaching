"use client";

import { PrinterIcon } from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import type { ReceiptData } from "@/features/fees/schemas/receipt";

import {
  ReceiptLayout,
  type ReceiptVariant,
} from "./receipt-layout";

/**
 * Zero-server receipt printing (08 §0.3/§1.7): clicking Print mounts the
 * print-CSS slip in a `[data-print-portal]` on `<body>` — the globals.css
 * print layer suppresses everything else — then calls `window.print()`.
 * Works fully offline; provisional slips carry the PROVISIONAL watermark
 * until the ack swaps in the official number (the caller passes live data,
 * so a reprint after sync shows `RCP-…` automatically).
 */
export function PrintReceiptButton({
  data,
  paymentId,
  variant = "a5",
  label = "Print receipt",
  disabled,
  buttonVariant = "outline",
}: {
  data: ReceiptData | undefined;
  paymentId?: string;
  variant?: ReceiptVariant;
  label?: string;
  disabled?: boolean;
  buttonVariant?: React.ComponentProps<typeof Button>["variant"];
}) {
  const [printing, setPrinting] = React.useState(false);

  React.useEffect(() => {
    if (!printing) return;
    // Let the portal commit before opening the dialog.
    const frame = requestAnimationFrame(() => window.print());
    const done = () => setPrinting(false);
    window.addEventListener("afterprint", done);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("afterprint", done);
    };
  }, [printing]);

  return (
    <>
      <Button
        type="button"
        variant={buttonVariant}
        onClick={() => setPrinting(true)}
        disabled={disabled === true || data === undefined}
      >
        <PrinterIcon />
        {label}
      </Button>
      {printing && data !== undefined
        ? createPortal(
            <div data-print-portal className="hidden print:block">
              <ReceiptLayout data={data} paymentId={paymentId} variant={variant} />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
