"use client";

import type { FieldValues } from "react-hook-form";

import {
  FormShellAlert,
  useFormShell,
  type FormShellProps,
} from "@/components/forms/form-shell";
import { SubmitButton } from "@/components/forms/submit-button";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";

/**
 * Side-sheet form container — the default surface for create/edit forms
 * launched from list pages (06 §5). Handles react-hook-form wiring,
 * ActionResult/enqueue submission, inline server-error mapping, and the
 * dirty-close guard. Render `<FormField>`s (ui/form.tsx) as children.
 *
 * ```tsx
 * <FormSheet open={open} onOpenChange={setOpen} title="New class"
 *   form={form} onSubmit={(values) => enqueueCreateClass(db, values)}>
 *   <FormField name="name" … />
 * </FormSheet>
 * ```
 */
export function FormSheet<TValues extends FieldValues, TResult = unknown>(
  props: FormShellProps<TValues, TResult>,
) {
  const shell = useFormShell(props);

  return (
    <Sheet open={props.open} onOpenChange={shell.handleOpenChange}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{props.title}</SheetTitle>
          {props.description !== undefined ? (
            <SheetDescription>{props.description}</SheetDescription>
          ) : (
            <SheetDescription className="sr-only">
              {props.title}
            </SheetDescription>
          )}
        </SheetHeader>
        <Form {...props.form}>
          <form
            onSubmit={(event) => void shell.handleSubmit(event)}
            noValidate
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
              <FormShellAlert alert={shell.alert} />
              {props.children}
            </div>
            <SheetFooter className="flex-row justify-end border-t">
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
            </SheetFooter>
          </form>
        </Form>
      </SheetContent>
    </Sheet>
  );
}
