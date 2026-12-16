"use client";

import * as React from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Imperative confirm dialog (UI doctrine: destructive actions sit behind
 * confirm dialogs with plain-language copy).
 *
 * ```tsx
 * const confirm = useConfirm();
 * if (await confirm({
 *   title: "Delete this section?",
 *   description: "Students enrolled in it keep their records.",
 *   confirmLabel: "Delete section",
 *   destructive: true,
 * })) { … }
 * ```
 *
 * `<ConfirmProvider>` is mounted once in `src/app/providers.tsx`; the hook
 * resolves `true` on confirm, `false` on cancel/escape/outside click.
 */

export interface ConfirmOptions {
  title: string;
  /** Plain-language consequence of the action ("This cannot be undone."). */
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Styles the confirm button destructively (red). */
  destructive?: boolean;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = React.createContext<ConfirmFn | null>(null);

interface PendingConfirm {
  options: ConfirmOptions;
  resolve: (confirmed: boolean) => void;
}

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = React.useState<PendingConfirm | null>(null);

  const confirm = React.useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      setPending((current) => {
        // A second confirm while one is open cancels the first — the UI can
        // only honestly ask one question at a time.
        current?.resolve(false);
        return { options, resolve };
      });
    });
  }, []);

  const settle = (confirmed: boolean) => {
    pending?.resolve(confirmed);
    setPending(null);
  };

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) settle(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pending?.options.title}</AlertDialogTitle>
            {pending?.options.description ? (
              <AlertDialogDescription>
                {pending.options.description}
              </AlertDialogDescription>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => settle(false)}>
              {pending?.options.cancelLabel ?? "Cancel"}
            </AlertDialogCancel>
            <AlertDialogAction
              className={cn(
                pending?.options.destructive === true &&
                  buttonVariants({ variant: "destructive" }),
              )}
              onClick={() => settle(true)}
            >
              {pending?.options.confirmLabel ?? "Confirm"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ConfirmContext.Provider>
  );
}

/** The imperative confirm function. Throws outside `<ConfirmProvider>`. */
export function useConfirm(): ConfirmFn {
  const confirm = React.useContext(ConfirmContext);
  if (confirm === null) {
    throw new Error("useConfirm must be used within <ConfirmProvider>");
  }
  return confirm;
}
