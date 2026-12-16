"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  Loader2Icon,
  PauseCircleIcon,
  PlayCircleIcon,
  VenetianMaskIcon,
} from "lucide-react";
import { useSession } from "next-auth/react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Textarea } from "@/components/ui/textarea";

import {
  setInstituteStatusAction,
  startImpersonationAction,
} from "../actions";

const reasonFormSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Give a short reason (at least 5 characters) — it is audited.")
    .max(500, "Keep the reason under 500 characters."),
});
type ReasonValues = z.infer<typeof reasonFormSchema>;

/**
 * Impersonation entry (ADR-2): reason is mandatory and audited; on success
 * the session is re-minted as the target institute's admin and the app
 * navigates into the tenant shell under the amber banner.
 */
export function ImpersonateButton({
  instituteId,
  instituteName,
}: {
  instituteId: string;
  instituteName: string;
}) {
  const router = useRouter();
  const { update } = useSession();
  const [open, setOpen] = React.useState(false);
  const [pending, startTransition] = React.useTransition();

  const form = useForm<ReasonValues>({
    resolver: zodResolver(reasonFormSchema),
    defaultValues: { reason: "" },
  });

  function onSubmit(values: ReasonValues) {
    startTransition(async () => {
      const result = await startImpersonationAction({
        instituteId,
        reason: values.reason,
      });
      if (result.ok) {
        // Pull the re-minted (impersonated) session into the client cache,
        // then enter the tenant shell.
        await update();
        router.replace(result.data.redirectTo as never);
        router.refresh();
      } else {
        toast.error("Could not start impersonation. Please try again.");
      }
    });
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <VenetianMaskIcon /> Impersonate admin
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Impersonate {instituteName}</DialogTitle>
          <DialogDescription>
            You will act as this institute&apos;s admin for up to 60 minutes.
            Every action is audited with your identity attached.
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            onSubmit={(event) => void form.handleSubmit(onSubmit)(event)}
            className="flex flex-col gap-4"
            noValidate
          >
            <FormField
              control={form.control}
              name="reason"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Reason</FormLabel>
                  <FormControl>
                    <Textarea
                      placeholder="e.g. Investigating a fee-receipt discrepancy reported by the admin"
                      {...field}
                    />
                  </FormControl>
                  <FormDescription>
                    Recorded in the audit log (required).
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <Button type="submit" disabled={pending}>
              {pending && <Loader2Icon className="animate-spin" />}
              {pending ? "Starting…" : "Start impersonation"}
            </Button>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

/** Suspend / reactivate with an explicit confirm (audited status flip). */
export function InstituteStatusCard({
  instituteId,
  instituteName,
  status,
}: {
  instituteId: string;
  instituteName: string;
  status: "active" | "suspended" | "archived";
}) {
  const router = useRouter();
  const [pending, startTransition] = React.useTransition();
  const deactivating = status === "active";

  function onConfirm() {
    startTransition(async () => {
      const result = await setInstituteStatusAction({
        instituteId,
        status: deactivating ? "suspended" : "active",
      });
      if (result.ok) {
        toast.success(
          deactivating
            ? `${instituteName} deactivated.`
            : `${instituteName} reactivated.`,
        );
        router.refresh();
      } else {
        toast.error("Could not update the institute status. Please try again.");
      }
    });
  }

  return (
    <Card className={deactivating ? "border-destructive/50" : undefined}>
      <CardHeader>
        <CardTitle>{deactivating ? "Danger zone" : "Reactivate"}</CardTitle>
        <CardDescription>
          {deactivating
            ? "Deactivating suspends the institute. Data is kept; the status flip is audited."
            : "This institute is currently suspended. Reactivating restores normal operation."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              variant={deactivating ? "destructive" : "outline"}
              disabled={pending || status === "archived"}
            >
              {deactivating ? <PauseCircleIcon /> : <PlayCircleIcon />}
              {deactivating ? "Deactivate institute" : "Reactivate institute"}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {deactivating
                  ? `Deactivate ${instituteName}?`
                  : `Reactivate ${instituteName}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {deactivating
                  ? "The institute is marked suspended. You can reactivate it here at any time."
                  : "The institute returns to active status."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={onConfirm}>
                {deactivating ? "Deactivate" : "Reactivate"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
