"use client";

import type { FieldValues } from "react-hook-form";

import {
  FormShellAlert,
  useFormShell,
  type FormShellProps,
} from "@/components/forms/form-shell";
import { SubmitButton } from "@/components/forms/submit-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Form } from "@/components/ui/form";

/**
 * Modal form container for short, focused forms (quick single-field edits,
 * small captures). Same contract and behavior as {@link FormSheet} — RHF
 * wiring, ActionResult/enqueue submission, inline server-error mapping,
 * dirty-close guard. Prefer FormSheet for anything longer than ~4 fields.
 */
export function FormDialog<TValues extends FieldValues, TResult = unknown>(
  props: FormShellProps<TValues, TResult>,
) {
  const shell = useFormShell(props);

  return (
    <Dialog open={props.open} onOpenChange={shell.handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          {props.description !== undefined ? (
            <DialogDescription>{props.description}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">
              {props.title}
            </DialogDescription>
          )}
        </DialogHeader>
        <Form {...props.form}>
          <form
            onSubmit={(event) => void shell.handleSubmit(event)}
            noValidate
            className="flex flex-col gap-4"
          >
            <FormShellAlert alert={shell.alert} />
            {props.children}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={shell.requestClose}
                disabled={shell.submitting}
              >
                {props.cancelLabel ?? "Cancel"}
              </Button>
              <SubmitButton pending={shell.submitting}>
                {props.submitLabel ?? "Save"}
              </SubmitButton>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
