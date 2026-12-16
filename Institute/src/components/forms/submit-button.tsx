"use client";

import { Loader2Icon } from "lucide-react";
import * as React from "react";
import { useFormStatus } from "react-dom";

import { Button } from "@/components/ui/button";

/**
 * Submit button with a pending state (06 §9 "Form submit" row: spinner +
 * disabled). Covers both submission styles:
 *
 * - **Server Action forms** (`<form action={...}>`) — `useFormStatus()`
 *   reports pending automatically; no prop needed.
 * - **react-hook-form** (`form.handleSubmit`) — pass
 *   `pending={form.formState.isSubmitting}`.
 */
export function SubmitButton({
  pending,
  children,
  disabled,
  ...props
}: React.ComponentProps<typeof Button> & {
  /** Explicit pending flag (RHF `formState.isSubmitting`). */
  pending?: boolean;
}) {
  const status = useFormStatus();
  const isPending = pending === true || status.pending;

  return (
    <Button
      type="submit"
      disabled={disabled === true || isPending}
      aria-busy={isPending}
      {...props}
    >
      {isPending ? <Loader2Icon className="animate-spin" /> : null}
      {children}
    </Button>
  );
}
