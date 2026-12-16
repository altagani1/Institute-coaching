"use client";

import * as React from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { useConfirm } from "@/components/confirm";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  applyActionError,
  AppError,
  validationError,
  type ErrorCode,
  type ErrorEnvelope,
} from "@/lib/errors";
import type { ActionResult } from "@/lib/result";

/**
 * Shared submission core for {@link FormSheet}/{@link FormDialog} (06 §5):
 * one `onSubmit` contract covering BOTH write paths —
 *
 * - **Online Server Action:** return its `ActionResult<T>`; failures map to
 *   inline field errors (`VAL_*` issues), a top-of-form alert (domain codes)
 *   or a retry toast (retryable codes), exactly per the 06 §5 table.
 * - **Offline enqueue:** call the module's typed enqueuer and return
 *   nothing; a successful enqueue IS success (05: "Saved on this device").
 *   Thrown `AppError`s (e.g. `SYNC_WRITES_FROZEN`) map through the same
 *   presentation rules.
 *
 * On success the form resets and the container closes. Closing with unsaved
 * edits asks "Discard changes?" first (dirty-close guard, via useConfirm).
 */

export type FormSubmitResult<TResult> =
  | ActionResult<TResult>
  | undefined
  | void;

export interface FormShellProps<
  TValues extends FieldValues,
  TResult = unknown,
> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** The `useForm` instance (resolver: `zodResolver(moduleSchema)`). */
  form: UseFormReturn<TValues>;
  /** Server Action call or offline enqueuer — see the contract above. */
  onSubmit: (
    values: TValues,
  ) => Promise<FormSubmitResult<TResult>> | FormSubmitResult<TResult>;
  /** Runs after a successful submit, before the container closes. */
  onSuccess?: (data: TResult | undefined) => void;
  submitLabel?: string;
  cancelLabel?: string;
  /** Keep the form open and reset it after success (rapid repeat entry). */
  stayOpenOnSuccess?: boolean;
  children: React.ReactNode;
}

export interface FormAlert {
  code: ErrorCode;
  message: string;
}

export interface FormShellState {
  alert: FormAlert | null;
  submitting: boolean;
  handleSubmit: (event?: React.BaseSyntheticEvent) => Promise<void>;
  /** Dirty-guarded close for the container's `onOpenChange`. */
  handleOpenChange: (open: boolean) => void;
  requestClose: () => void;
}

function toEnvelopeError(error: unknown): ErrorEnvelope["error"] {
  const appError =
    error instanceof AppError
      ? error
      : error instanceof z.ZodError
        ? validationError(error)
        : undefined;
  if (appError !== undefined) {
    return {
      code: appError.code,
      message: appError.message,
      ...(appError.details === undefined ? {} : { details: appError.details }),
      requestId: "local",
    };
  }
  return {
    code: "INT_UNEXPECTED",
    message: "Something went wrong while saving. Please try again.",
    requestId: "local",
  };
}

export function useFormShell<TValues extends FieldValues, TResult>(
  props: FormShellProps<TValues, TResult>,
): FormShellState {
  const { form, onSubmit, onSuccess, onOpenChange, stayOpenOnSuccess } = props;
  const confirm = useConfirm();
  const [alert, setAlert] = React.useState<FormAlert | null>(null);
  // Destructured during render on purpose: RHF's formState is a subscription
  // proxy — fields read here are tracked and stay fresh; reads that happen
  // only inside callbacks would be stale.
  const { isDirty, isSubmitting } = form.formState;

  const close = React.useCallback(() => {
    setAlert(null);
    onOpenChange(false);
  }, [onOpenChange]);

  const present = React.useCallback(
    (error: ErrorEnvelope["error"], retry: () => void) => {
      const presentation = applyActionError(form, error);
      if (presentation.kind === "form") {
        setAlert({ code: presentation.code, message: presentation.message });
      } else if (presentation.kind === "retryable") {
        // 06 §5: retryable/infra → toast with Retry; form state preserved.
        toast.error(presentation.message, {
          description: presentation.code,
          action: { label: "Retry", onClick: retry },
        });
      }
    },
    [form],
  );

  const handleSubmit = React.useMemo(
    () =>
      form.handleSubmit(async (values) => {
        setAlert(null);
        const retry = () => void handleSubmit();
        let result: FormSubmitResult<TResult>;
        try {
          result = await onSubmit(values);
        } catch (error) {
          present(toEnvelopeError(error), retry);
          return;
        }
        if (result !== undefined && !result.ok) {
          // ActionResult failures wrap the ADR-9 envelope: { error: { … } }.
          present(result.error.error, retry);
          return;
        }
        onSuccess?.(result === undefined ? undefined : result.data);
        form.reset();
        if (stayOpenOnSuccess !== true) close();
      }),
    [form, onSubmit, onSuccess, stayOpenOnSuccess, close, present],
  );

  const handleOpenChange = React.useCallback(
    (open: boolean) => {
      if (open) {
        onOpenChange(true);
        return;
      }
      if (isSubmitting) return; // never close mid-submit
      if (!isDirty) {
        close();
        return;
      }
      void confirm({
        title: "Discard changes?",
        description: "Your edits have not been saved.",
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
        destructive: true,
      }).then((discard) => {
        if (discard) {
          form.reset();
          close();
        }
      });
    },
    [form, confirm, close, onOpenChange, isDirty, isSubmitting],
  );

  return {
    alert,
    submitting: isSubmitting,
    handleSubmit,
    handleOpenChange,
    requestClose: () => handleOpenChange(false),
  };
}

/** Top-of-form domain-error alert (06 §5: message first, code small). */
export function FormShellAlert({ alert }: { alert: FormAlert | null }) {
  if (alert === null) return null;
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>{alert.message}</AlertTitle>
      <AlertDescription>
        <span className="font-mono text-xs">{alert.code}</span>
      </AlertDescription>
    </Alert>
  );
}
