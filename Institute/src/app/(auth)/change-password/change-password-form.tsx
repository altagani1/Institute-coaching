"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
import { ZxcvbnFactory } from "@zxcvbn-ts/core";
import { Loader2Icon, ShieldCheckIcon } from "lucide-react";
import { useSession } from "next-auth/react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { roleHome } from "@/lib/auth-routes";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { changePasswordAction } from "@/server/auth/actions";

const formSchema = z
  .object({
    currentPassword: z.string().min(1, "Enter your current password."),
    newPassword: z
      .string()
      .min(10, "Use at least 10 characters.")
      .max(128, "Use at most 128 characters."),
    confirmPassword: z.string(),
  })
  .refine((values) => values.newPassword === values.confirmPassword, {
    path: ["confirmPassword"],
    message: "Passwords don't match.",
  });

type FormValues = z.infer<typeof formSchema>;

// Same core-only scorer as the server gate (src/server/auth/password.ts).
const zxcvbn = new ZxcvbnFactory();

const STRENGTH_LABELS = [
  "Very weak",
  "Weak",
  "Fair",
  "Strong",
  "Very strong",
] as const;

const STRENGTH_BAR = [
  "bg-destructive",
  "bg-destructive",
  "bg-amber-500",
  "bg-emerald-500",
  "bg-emerald-600",
] as const;

/** zxcvbn score bar (04 §1.1: score ≥ 3 required). */
function StrengthMeter({ password, score }: { password: string; score: number }) {
  if (password.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5" aria-live="polite">
      <div className="flex gap-1" role="presentation">
        {[0, 1, 2, 3, 4].map((step) => (
          <span
            key={step}
            className={cn(
              "h-1.5 flex-1 rounded-full bg-muted transition-colors",
              step <= score && STRENGTH_BAR[score],
            )}
          />
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        Strength: <span className="font-medium">{STRENGTH_LABELS[score]}</span>
        {score < 3 && " — use a longer, less predictable phrase."}
      </p>
    </div>
  );
}

export function ChangePasswordForm() {
  const router = useRouter();
  const { data: session, update } = useSession();
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [pending, startTransition] = React.useTransition();

  const forced = session?.user.mustChangePassword === true;

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { currentPassword: "", newPassword: "", confirmPassword: "" },
  });

  const newPassword = useWatch({
    control: form.control,
    name: "newPassword",
    defaultValue: "",
  });
  const score = React.useMemo(() => {
    if (newPassword.length === 0) return 0;
    const inputs = [session?.user.email, session?.user.name].filter(
      (value): value is string => typeof value === "string",
    );
    return zxcvbn.check(newPassword, inputs).score;
  }, [newPassword, session?.user.email, session?.user.name]);

  function onSubmit(values: FormValues) {
    setServerError(null);
    startTransition(async () => {
      const result = await changePasswordAction({
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      });
      if (result.ok) {
        // Pull the re-minted claims (mustChangePassword now false) into the
        // client session, then land on the role home.
        await update();
        toast.success("Password updated", {
          description: "Other devices have been signed out.",
        });
        router.replace(roleHome(session?.user.role) as never);
        router.refresh();
      } else {
        const { code, message } = result.error.error;
        setServerError(
          code === "AUTH_INVALID_CREDENTIALS"
            ? "Your current password is incorrect."
            : code === "VAL_WEAK_PASSWORD" || code === "VAL_PASSWORD_BREACHED"
              ? message
              : "Something went wrong while changing your password. Please try again.",
        );
      }
    });
  }

  return (
    <Card>
      <CardHeader>
        <div className="mb-1 flex size-10 items-center justify-center rounded-full bg-muted">
          <ShieldCheckIcon className="size-5 text-muted-foreground" aria-hidden="true" />
        </div>
        <CardTitle>
          {forced ? "Choose a new password" : "Change password"}
        </CardTitle>
        <CardDescription>
          {forced
            ? "Your password was set by an administrator — please choose your own before continuing."
            : "Changing your password signs you out of all other devices."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Form {...form}>
          <form
            onSubmit={(event) => void form.handleSubmit(onSubmit)(event)}
            className="flex flex-col gap-4"
            noValidate
          >
            {serverError !== null && (
              <Alert variant="destructive">
                <AlertDescription>{serverError}</AlertDescription>
              </Alert>
            )}

            <FormField
              control={form.control}
              name="currentPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Current password</FormLabel>
                  <FormControl>
                    <Input
                      type="password"
                      autoComplete="current-password"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="newPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>New password</FormLabel>
                  <FormControl>
                    <Input
                      type="password"
                      autoComplete="new-password"
                      {...field}
                    />
                  </FormControl>
                  <StrengthMeter password={newPassword} score={score} />
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="confirmPassword"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Confirm new password</FormLabel>
                  <FormControl>
                    <Input
                      type="password"
                      autoComplete="new-password"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <Button type="submit" disabled={pending} className="w-full">
              {pending && <Loader2Icon className="animate-spin" />}
              {pending ? "Updating…" : "Update password"}
            </Button>
          </form>
        </Form>
      </CardContent>
    </Card>
  );
}
