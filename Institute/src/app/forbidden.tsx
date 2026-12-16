"use client";

import { useRouter } from "next/navigation";
import { ArrowLeftIcon, ShieldAlertIcon, UserRoundIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { signOutAction } from "@/server/auth/actions";

/**
 * Rendered by the `forbidden()` auth interrupt (experimental.authInterrupts,
 * 04 §2.4): a valid session lacking the required permission. Calm and
 * helpful — the user usually just followed a link their role can't open.
 */
export default function Forbidden() {
  const router = useRouter();

  return (
    <div className="flex min-h-svh flex-col items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-1 flex size-10 items-center justify-center rounded-full bg-muted">
            <ShieldAlertIcon
              className="size-5 text-muted-foreground"
              aria-hidden="true"
            />
          </div>
          <CardTitle>You don&apos;t have access to this page</CardTitle>
          <CardDescription>
            Your account&apos;s role doesn&apos;t include this area. If you
            think it should, ask your administrator.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Button onClick={() => router.back()} className="w-full">
            <ArrowLeftIcon /> Go back
          </Button>
          <Button
            variant="outline"
            className="w-full"
            onClick={() => {
              void signOutAction().then((result) => {
                router.replace(
                  (result.ok ? result.data.redirectTo : "/login") as never,
                );
                router.refresh();
              });
            }}
          >
            <UserRoundIcon /> Switch account
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
